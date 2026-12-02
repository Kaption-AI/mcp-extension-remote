/**
 * otp-guard (features/mcp-relay/otp-guard.feature.yaml) — the OtpGuard object's logic: codes, per-code attempts,
 * the account's wrong-guess count across codes, locks, sends and address counts.
 */
import { describe, expect, it } from "vitest";
import { OTP_LIMITS, OtpGuardCore, type VerifyAnswer } from "./otp-guard";

const codeOf = (a: VerifyAnswer) => ("code" in a ? a.code : "ok");
import { MemoryGuardStorage } from "./test-support/fake-otp-guard";

const HOUR = 3_600_000;

function guard(start = 1_800_000_000_000) {
  const clock = { now: start };
  const storage = new MemoryGuardStorage();
  const core = new OtpGuardCore(storage, () => clock.now);
  return { core, storage, clock };
}

async function wrong(core: OtpGuardCore, n: number) {
  const answers = [];
  for (let i = 0; i < n; i++) answers.push(await core.verify("000000"));
  return answers;
}

describe("otp-guard.CODE", () => {
  it("otp-guard.CODE.3 a correct code is accepted once", async () => {
    const { core } = guard();
    expect((await core.send("send", "123456")).ok).toBe(true);
    expect(await core.verify("123456")).toEqual({ ok: true });
    expect(await core.verify("123456")).toEqual({ ok: false, code: "otp_expired" });
  });

  it("otp-guard.CODE.1 a code expires after 5 minutes and a new code replaces the old one", async () => {
    const { core, clock } = guard();
    await core.send("send", "111111");
    await core.send("send", "222222");
    expect((await core.verify("111111")).ok).toBe(false);
    clock.now += OTP_LIMITS.codeTtlMs;
    expect(await core.verify("222222")).toEqual({ ok: false, code: "otp_expired" });
  });

  it("otp-guard.CODE.2 otp-guard.CODE.4 five wrong guesses discard a code; each answer says what is left", async () => {
    const { core } = guard();
    await core.send("send", "123456");
    const answers = await wrong(core, 5);
    expect(answers.slice(0, 4)).toEqual([4, 3, 2, 1].map((remaining) => ({ ok: false, code: "otp_invalid", remaining })));
    expect(answers[4]).toEqual({ ok: false, code: "otp_attempts_exceeded" });
    expect(await core.verify("123456")).toEqual({ ok: false, code: "otp_expired" });
  });
});

describe("otp-guard.ACCOUNT", () => {
  it("otp-guard.ACCOUNT.1 a new code does not reset the account's wrong guesses (send, 5 wrong, send again, wrong)", async () => {
    const { core } = guard();
    await core.send("send", "123456");
    await wrong(core, 5);
    await core.send("send", "654321");
    // The 6th wrong guess on the account: the new code has 5, the account only 4 left.
    expect(await core.verify("000000")).toEqual({ ok: false, code: "otp_invalid", remaining: 4 });
    expect((await core.lockState()).failures).toBe(6);
  });

  it("otp-guard.ACCOUNT.2 otp-guard.ACCOUNT.4 the 10th wrong guess across codes locks; the correct code is refused", async () => {
    const { core } = guard();
    await core.send("send", "123456");
    await wrong(core, 5);
    await core.send("send", "654321");
    const second = await wrong(core, 5);
    expect(second.slice(0, 4).map(codeOf)).toEqual(["otp_invalid", "otp_invalid", "otp_invalid", "otp_invalid"]);
    expect(second[4]).toEqual({ ok: false, code: "otp_locked", retryAfter: 3600 });
    expect(await core.verify("654321")).toEqual({ ok: false, code: "otp_locked", retryAfter: 3600 });
    expect((await core.lockState()).lockedForSeconds).toBe(3600);
  });

  it("otp-guard.ACCOUNT.4 a correct code sent before the lock is refused while locked", async () => {
    const { core } = guard();
    // 9 wrong guesses over two codes, then a third code: its correct value must not help once locked.
    await core.send("send", "111111");
    await wrong(core, 5);
    await core.send("send", "222222");
    await wrong(core, 4);
    await core.send("send", "333333");
    expect(codeOf(await core.verify("000000"))).toBe("otp_locked");
    expect(await core.verify("333333")).toMatchObject({ ok: false, code: "otp_locked" });
  });

  it("otp-guard.ACCOUNT.5 no code is sent while locked", async () => {
    const { core } = guard();
    await core.send("send", "111111");
    await wrong(core, 5);
    await core.send("send", "222222");
    await wrong(core, 5);
    expect(await core.send("send", "333333")).toEqual({ ok: false, code: "otp_locked", retryAfter: 3600 });
    expect(await core.send("resend", "333333")).toMatchObject({ ok: false, code: "otp_locked" });
  });

  it("otp-guard.ACCOUNT.3 locks escalate 1h → 4h → 24h, and start over a day after the last one ended", async () => {
    const { core, clock } = guard();
    const lockOnce = async () => {
      // A fresh hour each round so the send limit never interferes.
      await core.send("send", "111111");
      await wrong(core, 5);
      await core.send("send", "222222");
      const answers = await wrong(core, 5);
      return answers[4];
    };
    expect(await lockOnce()).toEqual({ ok: false, code: "otp_locked", retryAfter: 3600 });
    clock.now += HOUR;
    expect(await lockOnce()).toEqual({ ok: false, code: "otp_locked", retryAfter: 4 * 3600 });
    clock.now += 4 * HOUR;
    expect(await lockOnce()).toEqual({ ok: false, code: "otp_locked", retryAfter: 24 * 3600 });
    clock.now += 24 * HOUR;
    expect(await lockOnce()).toEqual({ ok: false, code: "otp_locked", retryAfter: 24 * 3600 });
    clock.now += 24 * HOUR + 24 * HOUR;
    expect(await lockOnce()).toEqual({ ok: false, code: "otp_locked", retryAfter: 3600 });
  });

  it("otp-guard.ACCOUNT.6 otp-guard.USERS.1 a normal sign-in (2 codes, typos) succeeds and leaves a clean count", async () => {
    const { core } = guard();
    await core.send("send", "123456");
    expect(codeOf(await core.verify("123465"))).toBe("otp_invalid");
    await core.send("resend", "777777");
    expect(codeOf(await core.verify("777778"))).toBe("otp_invalid");
    expect(await core.verify("777777")).toEqual({ ok: true });
    expect(await core.lockState()).toEqual({ lockedForSeconds: 0, level: 0, failures: 0 });
  });

  it("otp-guard.ACCOUNT.7 a guess with no pending code is answered expired and not counted", async () => {
    const { core } = guard();
    expect(await core.verify("000000")).toEqual({ ok: false, code: "otp_expired" });
    expect((await core.lockState()).failures).toBe(0);
  });

  it("otp-guard.ACCOUNT.2 wrong guesses older than 24 hours are forgotten", async () => {
    const { core, clock } = guard();
    await core.send("send", "111111");
    await wrong(core, 5);
    clock.now += 24 * HOUR;
    await core.send("send", "222222");
    expect(await core.verify("000000")).toEqual({ ok: false, code: "otp_invalid", remaining: 4 });
    expect((await core.lockState()).failures).toBe(1);
  });

  it("otp-guard.ACCOUNT.8 clear() lifts a lock and forgets the counts", async () => {
    const { core } = guard();
    await core.send("send", "111111");
    await wrong(core, 5);
    await core.send("send", "222222");
    await wrong(core, 5);
    expect((await core.lockState()).lockedForSeconds).toBe(3600);
    await core.clear();
    expect(await core.lockState()).toEqual({ lockedForSeconds: 0, level: 0, failures: 0 });
    expect((await core.send("send", "333333")).ok).toBe(true);
    expect(await core.verify("333333")).toEqual({ ok: true });
  });
});

describe("otp-guard.SENDS", () => {
  it("otp-guard.SENDS.1 at most 5 codes an hour, send and resend together", async () => {
    const { core, clock } = guard();
    for (const kind of ["send", "resend", "send", "resend", "send"] as const) {
      expect((await core.send(kind, "123456")).ok).toBe(true);
    }
    const refused = await core.send("send", "123456");
    expect(refused).toMatchObject({ ok: false, code: "rate_limited", limit: { policy: "otp-send-account", remaining: 0 } });
    expect(await core.send("resend", "123456")).toMatchObject({ ok: false, limit: { policy: "otp-send-account" } });
    clock.now += HOUR;
    expect((await core.send("send", "123456")).ok).toBe(true);
  });

  it("otp-guard.SENDS.2 resend keeps its own 3 per 10 minutes", async () => {
    const { core, clock } = guard();
    for (let i = 0; i < 3; i++) expect((await core.send("resend", "123456")).ok).toBe(true);
    expect(await core.send("resend", "123456")).toMatchObject({ ok: false, limit: { policy: "otp-resend-account" } });
    clock.now += 10 * 60_000;
    expect((await core.send("resend", "123456")).ok).toBe(true);
  });

  it("otp-guard.SENDS.4 an accepted send reports what is left", async () => {
    const { core } = guard();
    expect(await core.send("send", "123456")).toMatchObject({
      ok: true,
      limits: [{ policy: "otp-send-account", limit: 5, remaining: 4, resetSeconds: 3600 }],
    });
  });
});

describe("otp-guard.VERIFY_IP and address counters", () => {
  it("otp-guard.VERIFY_IP.1 otp-guard.VERIFY_IP.2 take/refund", async () => {
    const { core } = guard();
    for (let i = 0; i < 30; i++) expect((await core.take(OTP_LIMITS.ipVerifies)).ok).toBe(true);
    expect(await core.take(OTP_LIMITS.ipVerifies)).toMatchObject({ ok: false, limit: { policy: "otp-verify-ip", remaining: 0 } });
    await core.refund(OTP_LIMITS.ipVerifies);
    expect((await core.take(OTP_LIMITS.ipVerifies)).ok).toBe(true);
  });
});

describe("otp-guard.STORE", () => {
  it("otp-guard.STORE.2 parallel wrong guesses are each counted", async () => {
    const { core } = guard();
    await core.send("send", "123456");
    const answers = await Promise.all(Array.from({ length: 8 }, () => core.verify("000000")));
    const codes = answers.map(codeOf).sort();
    // Exactly the code's 5 tries are used: 4 invalid, 1 exceeded, the rest find no code. None slips through uncounted.
    expect(codes.filter((c) => c === "otp_invalid")).toHaveLength(4);
    expect(codes.filter((c) => c === "otp_attempts_exceeded")).toHaveLength(1);
    expect(codes.filter((c) => c === "otp_expired")).toHaveLength(3);
    expect((await core.lockState()).failures).toBe(5);
  });

  it("otp-guard.STORE.2 parallel guesses across two codes lock at exactly the 10th", async () => {
    const { core } = guard();
    await core.send("send", "111111");
    await Promise.all(Array.from({ length: 5 }, () => core.verify("000000")));
    await core.send("send", "222222");
    const answers = await Promise.all(Array.from({ length: 6 }, () => core.verify("000000")));
    expect(answers.filter((a) => codeOf(a) === "otp_locked")).toHaveLength(2); // the 10th locks, the 11th finds it locked
    expect((await core.lockState()).lockedForSeconds).toBe(3600);
  });

  it("otp-guard.STORE.2 parallel address takes never pass the limit", async () => {
    const { core } = guard();
    const answers = await Promise.all(Array.from({ length: 40 }, () => core.take(OTP_LIMITS.ipVerifies)));
    expect(answers.filter((a) => a.ok)).toHaveLength(30);
  });

  it("otp-guard.STORE.3 the data is dropped once every window and lock is over", async () => {
    const { core, storage, clock } = guard();
    await core.send("send", "111111");
    await core.verify("000000");
    expect(storage.alarm).toBeGreaterThan(clock.now);
    await core.expire(); // too early: kept, alarm moved
    expect(storage.data.size).toBe(1);
    clock.now += 25 * HOUR;
    await core.expire();
    expect(storage.data.size).toBe(0);
  });
});
