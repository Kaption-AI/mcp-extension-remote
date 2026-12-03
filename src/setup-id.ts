/**
 * mcp-connect-flow.SETUP_* (Kaption's features/mcp/mcp-connect-flow.feature.yaml) — connect from the website with a
 * setup ID.
 *
 *   SETUP_ID      The website's "Add to Claude" opens claude.ai's Add custom connector with
 *                 https://mcp.kaptionai.com/mcp?setup=<ID>. Only the relay makes IDs (signed, 7 days while nobody
 *                 approved one); making one writes nothing.
 *   SETUP_SIGNIN  On Connect, Claude opens the relay's sign-in page with the address as its `resource`. Each opening is
 *                 one attempt: an attempt id (given to Kaption: kaption://claim, the extension, an 8-character setup
 *                 code) and a browser secret (HttpOnly cookie) that only this page holds.
 *   SETUP_CLAIM   Kaption approves an attempt with a Kaption connect code — minted only after the WhatsApp handshake
 *                 proved the phone (connect-code.ts) — never with a phone taken on trust. The first claim ties the
 *                 setup ID to that phone for good; another phone is refused. The page then finishes the sign-in for
 *                 the approving phone, once.
 *
 * The ID alone grants nothing (SETUP_CLAIM.7): it is printed on a website button and stored in Claude's settings.
 */
import { maskPhone, normalizeConnectCode } from "./connect-code";
import { normalizeLanguage, type LanguageCode } from "../app/language";
import { normalizeAndValidatePhone, openState, sealState } from "./otp";
import { readSlidingCounter, slidingStatus, writeSlidingCounter, type LimitStatus } from "./rate-limit";

// ─── The ID (SETUP_ID.3-4) ───────────────────────────────────────────────────────────────

/** SETUP_ID.4 — an ID nobody approved works for 7 days after it was made. */
export const SETUP_ID_TTL_SECONDS = 7 * 86_400;
const RANDOM_BYTES = 14;
const MAC_BYTES = 6;
/** 14 random + 4 time + 1 flags + 6 signature = 25 bytes = 40 base32 characters. */
const ID_BYTES = RANDOM_BYTES + 4 + 1 + MAC_BYTES;
export const SETUP_ID_LENGTH = 40;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const FLAG_PREVIEW = 1;

function b32encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function b32decode(text: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function mac(secret: string, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`mcp-setup-id:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array(data))).slice(0, MAC_BYTES);
}

export interface SetupIdInfo {
  id: string;
  /** Epoch ms the ID was made. */
  createdAt: number;
  /** Epoch ms it stops working while nobody approved it. */
  expiresAt: number;
  /** Made with ?preview=1: works while MCP_SETUP_ID is "off" (testing on the live relay). */
  preview: boolean;
}

/** SETUP_ID.3 — a new ID, signed by the relay. */
export async function mintSetupId(secret: string, options: { now?: number; preview?: boolean } = {}): Promise<SetupIdInfo> {
  const now = options.now ?? Date.now();
  const bytes = new Uint8Array(ID_BYTES);
  bytes.set(crypto.getRandomValues(new Uint8Array(RANDOM_BYTES)), 0);
  new DataView(bytes.buffer).setUint32(RANDOM_BYTES, Math.floor(now / 1000));
  bytes[RANDOM_BYTES + 4] = options.preview ? FLAG_PREVIEW : 0;
  bytes.set(await mac(secret, bytes.slice(0, ID_BYTES - MAC_BYTES)), ID_BYTES - MAC_BYTES);
  const createdAt = Math.floor(now / 1000) * 1000;
  return { id: b32encode(bytes), createdAt, expiresAt: createdAt + SETUP_ID_TTL_SECONDS * 1000, preview: !!options.preview };
}

/** SETUP_ID.3 — the ID's facts when the relay signed it (any case accepted), else null. Says nothing about expiry. */
export async function readSetupId(secret: string, raw: unknown): Promise<SetupIdInfo | null> {
  if (typeof raw !== "string") return null;
  const id = raw.trim().toLowerCase();
  if (id.length !== SETUP_ID_LENGTH || !/^[a-z2-7]+$/.test(id)) return null;
  const bytes = b32decode(id);
  if (!bytes || bytes.length !== ID_BYTES) return null;
  const expected = await mac(secret, bytes.slice(0, ID_BYTES - MAC_BYTES));
  const got = bytes.slice(ID_BYTES - MAC_BYTES);
  let diff = 0;
  for (let i = 0; i < MAC_BYTES; i++) diff |= expected[i] ^ got[i];
  if (diff !== 0) return null;
  const createdAt = new DataView(bytes.buffer).getUint32(RANDOM_BYTES) * 1000;
  return {
    id,
    createdAt,
    expiresAt: createdAt + SETUP_ID_TTL_SECONDS * 1000,
    preview: (bytes[RANDOM_BYTES + 4] & FLAG_PREVIEW) !== 0,
  };
}

/** The setup ID an MCP address carries (https://mcp.kaptionai.com/mcp?setup=…), or null. */
export function setupParamFrom(address: unknown): string | null {
  if (typeof address !== "string") return null;
  try {
    const url = new URL(address);
    const value = url.searchParams.get("setup");
    return value && value.length <= 64 ? value : null;
  } catch {
    return null;
  }
}

/**
 * mcp-connect-flow.SETUP_ID.7-8 — what the website hands on with an ID: the visitor's page language and the website's
 * install click id (install attribution). Both ride in the connector address, the only thing Claude keeps, so the
 * sign-in page Claude opens later speaks that language and its install links carry that click.
 */
export interface SetupExtras {
  lang?: string | null;
  ref?: string | null;
}

const REF_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SETUP_ID.8 — a click id is a UUID; anything else is dropped. */
export function normalizeSetupRef(value: unknown): string | null {
  return typeof value === "string" && REF_PATTERN.test(value) ? value.toLowerCase() : null;
}

/** SETUP_ID.7-8 — `lang` and `ref` from a setup-ID connector address, normalized. */
export function setupExtrasFrom(address: unknown): { lang: LanguageCode | null; ref: string | null } {
  if (typeof address !== "string") return { lang: null, ref: null };
  try {
    const url = new URL(address);
    if (!url.searchParams.get("setup")) return { lang: null, ref: null };
    return { lang: normalizeLanguage(url.searchParams.get("lang")), ref: normalizeSetupRef(url.searchParams.get("ref")) };
  } catch {
    return { lang: null, ref: null };
  }
}

/** SETUP_ID.1, 7-8 — the connector address for an ID (with the website's language and click id when given). */
export function setupConnectorUrl(origin: string, id: string, extras: SetupExtras = {}): string {
  const lang = normalizeLanguage(extras.lang);
  const ref = normalizeSetupRef(extras.ref);
  return `${origin}/mcp?setup=${id}${lang ? `&lang=${encodeURIComponent(lang)}` : ""}${ref ? `&ref=${ref}` : ""}`;
}

/** SETUP_ID.1 — claude.ai's Add custom connector, filled in (the same link mcp-connect-flow.CLAUDE.3 builds). */
export function setupClaudeUrl(origin: string, id: string, extras: SetupExtras = {}): string {
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Kaption&connectorUrl=${encodeURIComponent(setupConnectorUrl(origin, id, extras))}`;
}

// ─── Gate (SETUP_FLAG.3) ─────────────────────────────────────────────────────────────────

/**
 * SETUP_FLAG.3, SETUP_SIGNIN.1 — whether the sign-in page honours this ID: MCP_SETUP_ID "on" for every ID; unset or
 * "off" (the default) only for IDs made with ?preview=1 (testing on the live relay); "kill" for none.
 */
export function setupSignInOn(envValue: string | undefined, info: SetupIdInfo): boolean {
  const value = (envValue ?? "").trim().toLowerCase();
  if (value === "kill") return false;
  if (value === "on") return true;
  return info.preview;
}

// ─── Storage ─────────────────────────────────────────────────────────────────────────────

export interface SetupDeps {
  kv: KVNamespace;
  secret: string;
  now?: () => number;
}

/** The setup ID's record: stored when its sign-in page is first shown (SETUP_ID.6); permanent once claimed. */
interface SetupRecord {
  phone?: string;
  claimedAt?: number;
}

export interface AttemptRecord {
  setupId: string;
  /** SHA-256 of the browser secret (SETUP_CLAIM.6). */
  secretHash: string;
  code: string;
  /** The app signing in, as the relay read it from the signed request ("Claude", "ChatGPT", …). */
  app: string;
  createdAt: number;
  status: "waiting" | "approved" | "done";
  phone?: string;
  via?: ClaimVia;
}

export type ClaimVia = "desktop" | "extension" | "code";

/** SETUP_SIGNIN.7 — an attempt (one opening of the sign-in page) lasts 30 minutes. */
export const ATTEMPT_TTL_SECONDS = 1800;
/** Ten years: a claimed setup ID is the phone's for good (the sealed record needs some expiry). */
const CLAIMED_SEAL_SECONDS = 10 * 365 * 86_400;
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

const setupKey = (id: string) => `setup:${id}`;
const attemptKey = (attemptId: string) => `setup-attempt:${attemptId}`;
const codeKey = (code: string) => `setup-code:${code}`;

function randomToken(bytes = 24): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomCode(): string {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < limit && code.length < 8) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return code;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function isAttemptId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

async function readSetup(deps: SetupDeps, id: string): Promise<SetupRecord | null> {
  const sealed = await deps.kv.get(setupKey(id));
  return sealed ? openState<SetupRecord>(sealed, deps.secret) : null;
}

async function writeSetup(deps: SetupDeps, info: SetupIdInfo, record: SetupRecord): Promise<void> {
  const now = deps.now?.() ?? Date.now();
  if (record.phone) {
    // SETUP_CLAIM.4 — claimed: for good.
    await deps.kv.put(setupKey(info.id), await sealState(record, CLAIMED_SEAL_SECONDS, deps.secret));
    return;
  }
  const ttl = Math.max(60, Math.ceil((info.expiresAt - now) / 1000));
  await deps.kv.put(setupKey(info.id), await sealState(record, ttl, deps.secret), { expirationTtl: ttl });
}

async function readAttempt(deps: SetupDeps, attemptId: string): Promise<AttemptRecord | null> {
  if (!isAttemptId(attemptId)) return null;
  const sealed = await deps.kv.get(attemptKey(attemptId));
  return sealed ? openState<AttemptRecord>(sealed, deps.secret) : null;
}

async function writeAttempt(deps: SetupDeps, attemptId: string, record: AttemptRecord): Promise<void> {
  const now = deps.now?.() ?? Date.now();
  const ttl = Math.max(60, Math.ceil((record.createdAt + ATTEMPT_TTL_SECONDS * 1000 - now) / 1000));
  await deps.kv.put(attemptKey(attemptId), await sealState(record, ttl, deps.secret), { expirationTtl: ttl });
}

/** Whether the ID still works: approved once (for good), or made less than 7 days ago. */
function usable(info: SetupIdInfo, record: SetupRecord | null, now: number): boolean {
  return !!record?.phone || info.expiresAt > now;
}

// ─── The sign-in page's attempt (SETUP_SIGNIN.2-7) ───────────────────────────────────────

export interface StartedAttempt {
  attemptId: string;
  /** Goes into the HttpOnly cookie only. */
  browserSecret: string;
  /** The 8-character setup code, ABCD-2345. */
  code: string;
  app: string;
  expiresAt: number;
  /** The setup ID's number when it was approved before (masked), else null. */
  maskedOwner: string | null;
}

/** SETUP_SIGNIN.7 — a new attempt for this page opening; null when the ID no longer works. */
export async function startAttempt(deps: SetupDeps, info: SetupIdInfo, app: string): Promise<StartedAttempt | null> {
  const now = deps.now?.() ?? Date.now();
  let record = await readSetup(deps, info.id);
  if (!usable(info, record, now)) return null;
  if (!record) {
    // SETUP_ID.6 — stored from its first sign-in page on.
    record = {};
    await writeSetup(deps, info, record);
  }
  const attemptId = randomToken(18);
  const browserSecret = randomToken(32);
  const code = randomCode();
  const attempt: AttemptRecord = {
    setupId: info.id,
    secretHash: await sha256(browserSecret),
    code,
    app: app.slice(0, 40) || "Claude",
    createdAt: now,
    status: "waiting",
  };
  await writeAttempt(deps, attemptId, attempt);
  await deps.kv.put(codeKey(code), await sealState({ attemptId }, ATTEMPT_TTL_SECONDS, deps.secret), { expirationTtl: ATTEMPT_TTL_SECONDS });
  return {
    attemptId,
    browserSecret,
    code: `${code.slice(0, 4)}-${code.slice(4)}`,
    app: attempt.app,
    expiresAt: now + ATTEMPT_TTL_SECONDS * 1000,
    maskedOwner: record.phone ? maskPhone(record.phone) : null,
  };
}

/** The attempt an app names: by its id (kaption://claim, the extension) or by its 8-character setup code. */
async function resolveAttempt(deps: SetupDeps, ref: { attempt?: unknown; code?: unknown }): Promise<{ attemptId: string; attempt: AttemptRecord } | null> {
  let attemptId: string | null = isAttemptId(ref.attempt) ? ref.attempt : null;
  if (!attemptId && ref.code !== undefined) {
    const code = normalizeConnectCode(ref.code);
    if (!code) return null;
    const sealed = await deps.kv.get(codeKey(code));
    const opened = sealed ? await openState<{ attemptId: string }>(sealed, deps.secret) : null;
    attemptId = opened?.attemptId ?? null;
  }
  if (!attemptId) return null;
  const attempt = await readAttempt(deps, attemptId);
  return attempt ? { attemptId, attempt } : null;
}

// ─── Lookup and claim (SETUP_CLAIM.1-5) ──────────────────────────────────────────────────

export type LookupResult =
  | { ok: true; app: string; taken: boolean; approved: boolean }
  | { ok: false; reason: "setup_expired" };

/** SETUP_CLAIM.1 — what the app's prompt needs, without changing anything. `phone`: the caller's (from its JWT). */
export async function lookupAttempt(
  deps: SetupDeps,
  ref: { attempt?: unknown; code?: unknown },
  phone: string,
  sameAccount: (a: string, b: string) => Promise<boolean>,
): Promise<LookupResult> {
  const now = deps.now?.() ?? Date.now();
  const found = await resolveAttempt(deps, ref);
  if (!found || found.attempt.status === "done") return { ok: false, reason: "setup_expired" };
  const info = await readSetupId(deps.secret, found.attempt.setupId);
  const record = info ? await readSetup(deps, info.id) : null;
  if (!info || !usable(info, record, now)) return { ok: false, reason: "setup_expired" };
  const taken = !!record?.phone && !(await sameAccount(record.phone, phone));
  return { ok: true, app: found.attempt.app, taken, approved: found.attempt.status === "approved" };
}

export type ClaimResult =
  | { ok: true; app: string; masked: string }
  | { ok: false; reason: "setup_expired" | "setup_taken" | "phone_mismatch" };

/**
 * SETUP_CLAIM.2-5 — approve one attempt for `provenPhone` (the phone behind a spent Kaption connect code; the caller
 * already checked it is the JWT's). The first claim ties the setup ID to that phone for good (SETUP_CLAIM.4).
 */
export async function claimAttempt(
  deps: SetupDeps,
  ref: { attempt?: unknown; code?: unknown },
  provenPhone: string,
  via: ClaimVia,
  sameAccount: (a: string, b: string) => Promise<boolean>,
): Promise<ClaimResult> {
  const now = deps.now?.() ?? Date.now();
  const phone = normalizeAndValidatePhone(provenPhone);
  if (!phone) return { ok: false, reason: "phone_mismatch" };
  const found = await resolveAttempt(deps, ref);
  if (!found || found.attempt.status === "done") return { ok: false, reason: "setup_expired" };
  const info = await readSetupId(deps.secret, found.attempt.setupId);
  const record = info ? await readSetup(deps, info.id) : null;
  if (!info || !usable(info, record, now)) return { ok: false, reason: "setup_expired" };
  if (record?.phone && !(await sameAccount(record.phone, phone))) return { ok: false, reason: "setup_taken" };
  if (found.attempt.status === "approved" && found.attempt.phone && !(await sameAccount(found.attempt.phone, phone))) {
    return { ok: false, reason: "setup_taken" };
  }
  if (!record?.phone) await writeSetup(deps, info, { phone, claimedAt: now });
  await writeAttempt(deps, found.attemptId, { ...found.attempt, status: "approved", phone: record?.phone ?? phone, via });
  return { ok: true, app: found.attempt.app, masked: maskPhone(record?.phone ?? phone) };
}

// ─── The page's poll and the finish (SETUP_SIGNIN.6, SETUP_CLAIM.6) ─────────────────────

export type PollResult =
  | { status: "waiting" }
  | { status: "approved"; phone: string; via: ClaimVia | null; setupId: string }
  | { status: "expired" };

/**
 * SETUP_CLAIM.6 — the attempt's state for the browser that opened it (its secret). `take`: an approved attempt is
 * spent here (marked done) so it finishes only once.
 */
export async function pollAttempt(deps: SetupDeps, attemptId: unknown, browserSecret: unknown, take: boolean): Promise<PollResult> {
  if (!isAttemptId(attemptId) || typeof browserSecret !== "string" || !browserSecret) return { status: "expired" };
  const attempt = await readAttempt(deps, attemptId);
  if (!attempt || attempt.secretHash !== (await sha256(browserSecret))) return { status: "expired" };
  if (attempt.status === "done") return { status: "expired" };
  if (attempt.status !== "approved" || !attempt.phone) return { status: "waiting" };
  if (take) {
    await writeAttempt(deps, attemptId, { ...attempt, status: "done" });
    await deps.kv.delete(codeKey(attempt.code));
  }
  return { status: "approved", phone: attempt.phone, via: attempt.via ?? null, setupId: attempt.setupId };
}

// ─── Routing (SETUP_CLAIM.8) ─────────────────────────────────────────────────────────────

/** SETUP_CLAIM.8 — the phone a claimed setup ID belongs to, or null (unknown, unsigned or never approved). */
export async function setupOwner(deps: SetupDeps, raw: unknown): Promise<string | null> {
  const info = await readSetupId(deps.secret, raw);
  if (!info) return null;
  const record = await readSetup(deps, info.id);
  return record?.phone ?? null;
}

// ─── Limits (SETUP_ID.5, SETUP_CLAIM.5) ──────────────────────────────────────────────────

/** SETUP_ID.5 — IDs made per network address. */
export const SETUP_MINT_POLICY = { name: "setup-id-mint-ip", limit: 30, windowSeconds: 600 };
/** SETUP_CLAIM.5 — wrong attempt ids or codes per account. */
export const SETUP_WRONG_POLICY = { name: "setup-claim-wrong-account", limit: 20, windowSeconds: 600 };

async function take(kv: KVNamespace, key: string, policy: { name: string; limit: number; windowSeconds: number }): Promise<{ allowed: boolean; status: LimitStatus }> {
  const counter = await readSlidingCounter(kv, key);
  const status = slidingStatus(counter, policy.name, policy.limit, policy.windowSeconds);
  if (status.remaining <= 0) return { allowed: false, status };
  await writeSlidingCounter(kv, key, counter.count + 1, policy.windowSeconds);
  return { allowed: true, status: { ...status, remaining: status.remaining - 1, resetSeconds: policy.windowSeconds } };
}

/** SETUP_ID.5 — counts one ID made from this address when allowed. */
export function takeMint(kv: KVNamespace, ip: string) {
  return take(kv, `rate:setup-mint:${ip}`, SETUP_MINT_POLICY);
}

/** SETUP_CLAIM.5 — the wrong-reference allowance left to this account. */
export async function wrongLimit(kv: KVNamespace, accountRef: string): Promise<LimitStatus> {
  const p = SETUP_WRONG_POLICY;
  return slidingStatus(await readSlidingCounter(kv, `rate:setup-wrong:${accountRef}`), p.name, p.limit, p.windowSeconds);
}

/** SETUP_CLAIM.5 — counts a wrong attempt id or code. */
export async function countWrong(kv: KVNamespace, accountRef: string): Promise<void> {
  const p = SETUP_WRONG_POLICY;
  const key = `rate:setup-wrong:${accountRef}`;
  const { count } = await readSlidingCounter(kv, key);
  await writeSlidingCounter(kv, key, count + 1, p.windowSeconds);
}

// ─── KPI (SETUP_KPI.1) ───────────────────────────────────────────────────────────────────

export type SetupStep = "created" | "signin_shown" | "claim_requested" | "claimed" | "claim_refused" | "oauth_completed";

/** SETUP_KPI.1, SAFETY.3 — one log line per step: the step and enums only, never an ID, code or phone. */
export function setupKpiLine(step: SetupStep, detail?: string | null): string {
  const safe = (detail ?? "").replace(/[^a-z0-9_-]/gi, "").slice(0, 32);
  return `[setup] ${step}${safe ? ` ${safe}` : ""}`;
}

export function logSetup(step: SetupStep, detail?: string | null): void {
  console.log(setupKpiLine(step, detail));
}

/** The app's name the prompt shows, from where the sign-in returns (the host can't be faked) or its registered name. */
export function setupAppName(destination: string | null, registeredName: string | null): string {
  if (destination === "claude.ai" || destination?.endsWith(".claude.ai")) return "Claude";
  if (destination === "chatgpt.com" || destination?.endsWith(".chatgpt.com")) return "ChatGPT";
  const name = (registeredName ?? "").replace(/[\u0000-\u001f<>]/g, "").trim();
  return name ? name.slice(0, 40) : "Claude";
}
