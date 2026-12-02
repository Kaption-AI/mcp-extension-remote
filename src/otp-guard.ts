/**
 * otp-guard (features/mcp-relay/otp-guard.feature.yaml) — the sign-in code and every count around it, kept in a
 * Durable Object instead of KV.
 *
 * One object per account (`acct:<accountRef>`): the pending code, its wrong guesses, the account's wrong guesses
 * across codes, its lock, and how many codes it was sent. One object per address (`ip:<ip>`): codes requested and
 * wrong guesses from that address. otp-guard.STORE.2 — each object runs one request at a time (the queue below, on
 * top of the runtime's input gates), so parallel guesses are each counted.
 */
import type { LimitStatus } from "./rate-limit";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const OTP_LIMITS = {
  /** otp-guard.CODE.1 */
  codeTtlMs: 5 * MINUTE,
  /** otp-guard.CODE.2 */
  attemptsPerCode: 5,
  /** otp-guard.ACCOUNT.2 */
  accountFailures: 10,
  failureWindowMs: 24 * HOUR,
  /** otp-guard.ACCOUNT.3 — first, second and later locks. */
  lockoutsMs: [1 * HOUR, 4 * HOUR, 24 * HOUR],
  lockMemoryMs: 24 * HOUR,
  /** otp-guard.SENDS.1 */
  accountSends: { name: "otp-send-account", limit: 5, windowSeconds: 3600 },
  /** otp-guard.SENDS.2 */
  accountResends: { name: "otp-resend-account", limit: 3, windowSeconds: 600 },
  /** otp-guard.SENDS.3 */
  ipSends: { name: "otp-send-ip", limit: 100, windowSeconds: 3600 },
  /** otp-guard.VERIFY_IP.1 */
  ipVerifies: { name: "otp-verify-ip", limit: 30, windowSeconds: 3600 },
} as const;

export interface WindowPolicy {
  name: string;
  limit: number;
  windowSeconds: number;
}

interface Window {
  count: number;
  start: number;
}

interface AccountState {
  code?: { code: string; attempts: number; createdAt: number };
  failures?: Window;
  lock?: { until: number; level: number };
  sends?: Window;
  resends?: Window;
}

interface IpState {
  [policy: string]: Window | undefined;
}

export type SendAnswer =
  | { ok: true; limits: LimitStatus[] }
  | { ok: false; code: "otp_locked"; retryAfter: number }
  | { ok: false; code: "rate_limited"; limit: LimitStatus };

export type VerifyAnswer =
  | { ok: true }
  | { ok: false; code: "otp_locked"; retryAfter: number }
  | { ok: false; code: "otp_expired" }
  | { ok: false; code: "otp_attempts_exceeded" }
  | { ok: false; code: "otp_invalid"; remaining: number };

export type TakeAnswer = { ok: true; limit: LimitStatus } | { ok: false; limit: LimitStatus };

/** The storage calls the guard uses (Durable Object storage, or a Map in tests). */
export interface GuardStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
}

function live(w: Window | undefined, windowMs: number, now: number): Window | undefined {
  return w && now - w.start >= 0 && now - w.start < windowMs ? w : undefined;
}

function status(w: Window | undefined, policy: WindowPolicy, now: number): LimitStatus {
  const windowMs = policy.windowSeconds * 1000;
  const current = live(w, windowMs, now);
  const reset = current ? Math.max(1, Math.ceil((current.start + windowMs - now) / 1000)) : policy.windowSeconds;
  return {
    policy: policy.name,
    limit: policy.limit,
    windowSeconds: policy.windowSeconds,
    remaining: Math.max(0, policy.limit - (current?.count ?? 0)),
    resetSeconds: Math.min(policy.windowSeconds, reset),
  };
}

function bump(w: Window | undefined, windowMs: number, now: number): Window {
  const current = live(w, windowMs, now);
  return current ? { count: current.count + 1, start: current.start } : { count: 1, start: now };
}

/** Constant-time comparison of two codes. */
function sameCode(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** When everything in an account's state is over (otp-guard.STORE.3). */
function accountEnd(s: AccountState): number {
  return Math.max(
    s.code ? s.code.createdAt + OTP_LIMITS.codeTtlMs : 0,
    s.failures ? s.failures.start + OTP_LIMITS.failureWindowMs : 0,
    s.lock ? s.lock.until + OTP_LIMITS.lockMemoryMs : 0,
    s.sends ? s.sends.start + OTP_LIMITS.accountSends.windowSeconds * 1000 : 0,
    s.resends ? s.resends.start + OTP_LIMITS.accountResends.windowSeconds * 1000 : 0,
  );
}

/**
 * The guard's logic over a storage, one call at a time. The Durable Object below is a thin shell around it; tests
 * drive it with a Map.
 */
export class OtpGuardCore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: GuardStorage,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  /** otp-guard.STORE.2 — one call at a time. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async saveAccount(s: AccountState): Promise<void> {
    await this.storage.put("acct", s);
    await this.storage.setAlarm(accountEnd(s) + MINUTE);
  }

  private lockedFor(s: AccountState, now: number): number {
    return s.lock && s.lock.until > now ? Math.ceil((s.lock.until - now) / 1000) : 0;
  }

  /**
   * Count a code being sent and keep it as the pending code. otp-guard.SENDS.1-2, otp-guard.ACCOUNT.5, otp-guard.CODE.1
   */
  send(kind: "send" | "resend", code: string): Promise<SendAnswer> {
    return this.serial(async () => {
      const now = this.clock();
      const s = (await this.storage.get<AccountState>("acct")) ?? {};
      const locked = this.lockedFor(s, now);
      if (locked) return { ok: false, code: "otp_locked", retryAfter: locked };

      const sends = status(s.sends, OTP_LIMITS.accountSends, now);
      if (sends.remaining <= 0) return { ok: false, code: "rate_limited", limit: sends };
      const limits = [sends];
      if (kind === "resend") {
        const resends = status(s.resends, OTP_LIMITS.accountResends, now);
        if (resends.remaining <= 0) return { ok: false, code: "rate_limited", limit: resends };
        s.resends = bump(s.resends, OTP_LIMITS.accountResends.windowSeconds * 1000, now);
        limits.push(status(s.resends, OTP_LIMITS.accountResends, now));
      }
      s.sends = bump(s.sends, OTP_LIMITS.accountSends.windowSeconds * 1000, now);
      limits[0] = status(s.sends, OTP_LIMITS.accountSends, now);
      // otp-guard.CODE.1 — a new code replaces the previous one; otp-guard.ACCOUNT.1 — the account's count stays.
      s.code = { code, attempts: 0, createdAt: now };
      await this.saveAccount(s);
      return { ok: true, limits };
    });
  }

  /** Check a guess. otp-guard.CODE.2-4, otp-guard.ACCOUNT.1-4, otp-guard.ACCOUNT.6-7 */
  verify(guess: string): Promise<VerifyAnswer> {
    return this.serial(async () => {
      const now = this.clock();
      const s = (await this.storage.get<AccountState>("acct")) ?? {};
      // otp-guard.ACCOUNT.4 — locked: refused before the code is looked at, the right one included.
      const locked = this.lockedFor(s, now);
      if (locked) return { ok: false, code: "otp_locked", retryAfter: locked };

      // otp-guard.ACCOUNT.7 — nothing pending: nothing to guess, nothing counted.
      if (!s.code || now - s.code.createdAt >= OTP_LIMITS.codeTtlMs) {
        if (s.code) {
          delete s.code;
          await this.saveAccount(s);
        }
        return { ok: false, code: "otp_expired" };
      }

      if (sameCode(s.code.code, guess)) {
        // otp-guard.CODE.3, otp-guard.ACCOUNT.6
        delete s.code;
        delete s.failures;
        await this.saveAccount(s);
        return { ok: true };
      }

      // otp-guard.ACCOUNT.1-2 — every wrong guess counts on the account, whatever code it was meant for.
      s.code.attempts += 1;
      s.failures = bump(s.failures, OTP_LIMITS.failureWindowMs, now);
      if (s.failures.count >= OTP_LIMITS.accountFailures) {
        // otp-guard.ACCOUNT.3 — escalate when the previous lock ended less than a day ago.
        const level = s.lock && now - s.lock.until < OTP_LIMITS.lockMemoryMs ? s.lock.level + 1 : 1;
        const ms = OTP_LIMITS.lockoutsMs[Math.min(level, OTP_LIMITS.lockoutsMs.length) - 1];
        s.lock = { until: now + ms, level };
        delete s.failures;
        delete s.code;
        await this.saveAccount(s);
        return { ok: false, code: "otp_locked", retryAfter: Math.ceil(ms / 1000) };
      }
      if (s.code.attempts >= OTP_LIMITS.attemptsPerCode) {
        // otp-guard.CODE.2
        delete s.code;
        await this.saveAccount(s);
        return { ok: false, code: "otp_attempts_exceeded" };
      }
      await this.saveAccount(s);
      // otp-guard.CODE.4
      const remaining = Math.min(
        OTP_LIMITS.attemptsPerCode - s.code.attempts,
        OTP_LIMITS.accountFailures - s.failures.count,
      );
      return { ok: false, code: "otp_invalid", remaining };
    });
  }

  /** otp-guard.ACCOUNT.8 — forget everything about the account (lock, counts, pending code). */
  clear(): Promise<void> {
    return this.serial(() => this.storage.deleteAll());
  }

  /** Read-only view of an account's lock, for tests and support. */
  lockState(): Promise<{ lockedForSeconds: number; level: number; failures: number }> {
    return this.serial(async () => {
      const now = this.clock();
      const s = (await this.storage.get<AccountState>("acct")) ?? {};
      return {
        lockedForSeconds: this.lockedFor(s, now),
        level: s.lock?.level ?? 0,
        failures: live(s.failures, OTP_LIMITS.failureWindowMs, now)?.count ?? 0,
      };
    });
  }

  // ─── address (IP) counters ───────────────────────────────────────────────

  /** Take one unit of an address policy if any is left. otp-guard.SENDS.3, otp-guard.VERIFY_IP.1 */
  take(policy: WindowPolicy): Promise<TakeAnswer> {
    return this.serial(async () => {
      const now = this.clock();
      const s = (await this.storage.get<IpState>("ip")) ?? {};
      const before = status(s[policy.name], policy, now);
      if (before.remaining <= 0) return { ok: false, limit: before };
      s[policy.name] = bump(s[policy.name], policy.windowSeconds * 1000, now);
      await this.storage.put("ip", s);
      await this.storage.setAlarm(now + policy.windowSeconds * 1000 + MINUTE);
      return { ok: true, limit: status(s[policy.name], policy, now) };
    });
  }

  /** Give back a unit taken for a request that turned out not to count. otp-guard.VERIFY_IP.2 */
  refund(policy: WindowPolicy): Promise<void> {
    return this.serial(async () => {
      const now = this.clock();
      const s = (await this.storage.get<IpState>("ip")) ?? {};
      const current = live(s[policy.name], policy.windowSeconds * 1000, now);
      if (!current || current.count <= 0) return;
      s[policy.name] = { count: current.count - 1, start: current.start };
      await this.storage.put("ip", s);
    });
  }

  /** otp-guard.STORE.3 — drop the object's data once every window and lock in it is over. */
  expire(): Promise<void> {
    return this.serial(async () => {
      const now = this.clock();
      const acct = await this.storage.get<AccountState>("acct");
      const ip = await this.storage.get<IpState>("ip");
      let end = acct ? accountEnd(acct) : 0;
      if (ip) {
        for (const [name, w] of Object.entries(ip)) {
          const policy = Object.values(OTP_LIMITS).find((p) => typeof p === "object" && "name" in p && p.name === name) as
            | WindowPolicy
            | undefined;
          if (w) end = Math.max(end, w.start + (policy?.windowSeconds ?? 3600) * 1000);
        }
      }
      if (end <= now) await this.storage.deleteAll();
      else await this.storage.setAlarm(end + MINUTE);
    });
  }
}

/** What a route calls on an OtpGuard object. */
export type OtpGuardStub = Pick<OtpGuardCore, "send" | "verify" | "clear" | "lockState" | "take" | "refund">;

export interface GuardNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
}

/** otp-guard.STORE.4 — no binding, no sign-in: callers turn the throw into a 500. */
export function guardFor(env: { OTP_GUARD?: GuardNamespace }, name: string): OtpGuardStub {
  const ns = env.OTP_GUARD;
  if (!ns) throw new Error("OTP_GUARD binding missing");
  return ns.get(ns.idFromName(name)) as OtpGuardStub;
}

export const accountGuard = (env: { OTP_GUARD?: GuardNamespace }, accountRef: string) => guardFor(env, `acct:${accountRef}`);
export const ipGuard = (env: { OTP_GUARD?: GuardNamespace }, ip: string) => guardFor(env, `ip:${ip}`);
