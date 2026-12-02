/**
 * otp-guard (features/mcp-relay/otp-guard.feature.yaml) — the four sign-in code routes end to end against the
 * OtpGuard objects: cross-code lock, sends counted across send/resend and both flows, the address limit on verify,
 * the page messages, and a normal sign-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ env: {} as any }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: state.env }) }));

import { POST as extSend } from "@/app/ext-auth/send-otp/route";
import { POST as extVerify } from "@/app/ext-auth/verify-otp/route";
import { POST as authSend } from "@/app/authorize/send-otp/route";
import { POST as authResend } from "@/app/authorize/resend-otp/route";
import { POST as authVerify } from "@/app/authorize/verify-otp/route";
import { FakeKV } from "./test-support/fake-kv";
import { fakeOtpGuardNamespace } from "./test-support/fake-otp-guard";
import { deriveAccountRef } from "./otp";

const PHONE = "15555550123";
const IP = "192.0.2.10";

function post(path: string, body: unknown, ip = IP): Request {
  return new Request(`https://mcp.kaptionai.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });
}

let sent: string[] = [];

beforeEach(() => {
  sent = [];
  state.env = {
    OAUTH_KV: new FakeKV(),
    OTP_GUARD: fakeOtpGuardNamespace(),
    PHONE_REF_SECRET: "phone-ref-secret",
    EPHEMERAL_STATE_SECRET: "ephemeral-state-secret",
    INTERNAL_API_BASE_URL: "https://api.example.test",
    INTERNAL_API_KEY: "internal-api-key",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).code);
      return new Response("{}", { status: 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const lastCode = () => sent[sent.length - 1];
const wrongOf = (code: string) => (code === "000000" ? "111111" : "000000");

async function extGuess(code: string, ip = IP, phone = PHONE) {
  return extVerify(post("/ext-auth/verify-otp", { phone, code }, ip));
}

describe("otp-guard on /ext-auth", () => {
  it("otp-guard.USERS.1 otp-guard.ACCOUNT.6 a sign-in with a typo and a second code returns a cloud token", async () => {
    expect((await extSend(post("/ext-auth/send-otp", { phone: PHONE }))).status).toBe(200);
    const typo = await extGuess(wrongOf(lastCode()));
    expect(typo.status).toBe(400);
    expect(await typo.json()).toMatchObject({ code: "otp_invalid", errorKey: "err.otp_invalid", errorParams: { remaining: "4" } });
    expect((await extSend(post("/ext-auth/send-otp", { phone: PHONE }))).status).toBe(200);
    const ok = await extGuess(lastCode());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, cloud_token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const accountRef = (await deriveAccountRef(PHONE, "phone-ref-secret"))!;
    expect(await state.env.OTP_GUARD.object(`acct:${accountRef}`).lockState()).toEqual({ lockedForSeconds: 0, level: 0, failures: 0 });
  });

  it("otp-guard.ACCOUNT.1 otp-guard.ACCOUNT.2 otp-guard.ACCOUNT.4 code, 5 wrong, new code, wrong guesses: locked at the 10th, the right code refused", async () => {
    await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    for (let i = 0; i < 5; i++) await extGuess(wrongOf(lastCode()));
    await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    const code = lastCode();
    const sixth = await extGuess(wrongOf(code));
    expect(await sixth.json()).toMatchObject({ code: "otp_invalid", errorParams: { remaining: "4" } });
    for (let i = 0; i < 3; i++) await extGuess(wrongOf(code));
    const tenth = await extGuess(wrongOf(code));
    expect(tenth.status).toBe(429);
    expect(tenth.headers.get("retry-after")).toBe("3600");
    expect(await tenth.json()).toMatchObject({
      code: "otp_locked",
      retry_after: 3600,
      error: "Too many wrong codes. For your security, sign-in is paused. Try again in 60 minutes.",
      errorKey: "err.otp_locked",
      errorParams: { minutes: "60" },
    });
    const right = await extGuess(code);
    expect(right.status).toBe(429);
    expect(await right.json()).toMatchObject({ code: "otp_locked" });
    // otp-guard.ACCOUNT.5 — and no new code goes out.
    const before = sent.length;
    const send = await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    expect(send.status).toBe(429);
    expect(await send.json()).toMatchObject({ code: "otp_locked" });
    expect(sent.length).toBe(before);
  });

  it("otp-guard.ACCOUNT.2 the lock is per account, shared by both flows", async () => {
    await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    for (let i = 0; i < 5; i++) await extGuess(wrongOf(lastCode()));
    const authorize = await authSend(post("/authorize/send-otp", { phone: PHONE, oauthReqInfo: "signed" }));
    const { verifyTicket } = (await authorize.json()) as { verifyTicket: string };
    let last: Response | null = null;
    for (let i = 0; i < 5; i++) last = await authVerify(post("/authorize/verify-otp", { verifyTicket, code: wrongOf(lastCode()) }));
    expect(last!.status).toBe(429);
    expect(await last!.json()).toMatchObject({ code: "otp_locked" });
    expect((await extGuess(lastCode())).status).toBe(429);
  });

  it("otp-guard.STORE.2 parallel wrong guesses on the route are all counted", async () => {
    await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    const code = lastCode();
    const answers = await Promise.all(Array.from({ length: 12 }, () => extGuess(wrongOf(code))));
    const bodies = (await Promise.all(answers.map((r) => r.json()))) as { code: string }[];
    expect(bodies.filter((b) => b.code === "otp_invalid")).toHaveLength(4);
    expect(bodies.filter((b) => b.code === "otp_attempts_exceeded")).toHaveLength(1);
    const accountRef = (await deriveAccountRef(PHONE, "phone-ref-secret"))!;
    expect((await state.env.OTP_GUARD.object(`acct:${accountRef}`).lockState()).failures).toBe(5);
  });
});

describe("otp-guard.SENDS on both flows", () => {
  it("otp-guard.SENDS.1 send and resend share 5 codes an hour, across /authorize and /ext-auth", async () => {
    const first = await authSend(post("/authorize/send-otp", { phone: PHONE, oauthReqInfo: "signed" }));
    expect(first.status).toBe(200);
    expect(first.headers.get("ratelimit-limit")).toBe("5");
    expect(first.headers.get("ratelimit-remaining")).toBe("4");
    expect(first.headers.get("ratelimit-policy")).toBe("5;w=3600, 100;w=3600");
    let { verifyTicket } = (await first.json()) as { verifyTicket: string };
    for (let i = 0; i < 3; i++) {
      const resend = await authResend(post("/authorize/resend-otp", { verifyTicket }));
      expect(resend.status).toBe(200);
      verifyTicket = ((await resend.json()) as { verifyTicket: string }).verifyTicket;
    }
    expect((await extSend(post("/ext-auth/send-otp", { phone: PHONE }))).status).toBe(200);
    expect(sent).toHaveLength(5);

    for (const refused of [
      await extSend(post("/ext-auth/send-otp", { phone: PHONE })),
      await authSend(post("/authorize/send-otp", { phone: PHONE, oauthReqInfo: "signed" })),
    ]) {
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ code: "rate_limited", policy: "otp-send-account", errorKey: "err.too_many_otp" });
    }
    expect(sent).toHaveLength(5);
  });

  it("otp-guard.SENDS.1 a resend after 5 sends is refused by the hourly limit", async () => {
    const first = await authSend(post("/authorize/send-otp", { phone: PHONE, oauthReqInfo: "signed" }));
    const { verifyTicket } = (await first.json()) as { verifyTicket: string };
    for (let i = 0; i < 4; i++) await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    const resend = await authResend(post("/authorize/resend-otp", { verifyTicket }));
    expect(resend.status).toBe(429);
    expect(resend.headers.get("retry-after")).toBe("3600");
    expect(await resend.json()).toMatchObject({ policy: "otp-send-account", errorKey: "err.too_many_otp" });
    expect(sent).toHaveLength(5);
  });

  it("otp-guard.SENDS.2 resend keeps its 3 per 10 minutes", async () => {
    const first = await authSend(post("/authorize/send-otp", { phone: PHONE, oauthReqInfo: "signed" }));
    let { verifyTicket } = (await first.json()) as { verifyTicket: string };
    for (let i = 0; i < 3; i++) {
      verifyTicket = ((await (await authResend(post("/authorize/resend-otp", { verifyTicket }))).json()) as { verifyTicket: string }).verifyTicket;
    }
    const fourth = await authResend(post("/authorize/resend-otp", { verifyTicket }));
    expect(fourth.status).toBe(429);
    expect(await fourth.json()).toMatchObject({ policy: "otp-resend-account", errorKey: "err.too_many_resends" });
  });

  it("otp-guard.SENDS.3 an address gets 100 codes an hour across accounts", async () => {
    for (let i = 0; i < 100; i++) {
      const phone = `1555555${String(i).padStart(4, "0")}`;
      expect((await extSend(post("/ext-auth/send-otp", { phone }))).status).toBe(200);
    }
    const refused = await extSend(post("/ext-auth/send-otp", { phone: "15555559999" }));
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ policy: "otp-send-ip", errorKey: "err.too_many_requests" });
  });
});

describe("otp-guard.VERIFY_IP on both verify routes", () => {
  it("otp-guard.VERIFY_IP.1 30 wrong guesses an hour per address, across accounts and flows", async () => {
    // 10 accounts × 3 wrong guesses each, from one address, on /ext-auth.
    for (let i = 0; i < 10; i++) {
      const phone = `1555555${String(i).padStart(4, "0")}`;
      await extSend(post("/ext-auth/send-otp", { phone }));
      for (let j = 0; j < 3; j++) expect((await extGuess(wrongOf(lastCode()), IP, phone)).status).toBe(400);
    }
    const ext = await extGuess("123456");
    expect(ext.status).toBe(429);
    expect(ext.headers.get("retry-after")).toBeTruthy();
    expect(await ext.json()).toMatchObject({ code: "rate_limited", policy: "otp-verify-ip", errorKey: "err.too_many_attempts" });

    // /authorize/verify-otp from the same address is refused before the code is looked at — even the right one.
    const authorize = await authSend(post("/authorize/send-otp", { phone: PHONE, oauthReqInfo: "signed" }, "203.0.113.5"));
    const { verifyTicket } = (await authorize.json()) as { verifyTicket: string };
    const blocked = await authVerify(post("/authorize/verify-otp", { verifyTicket, code: lastCode() }));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ policy: "otp-verify-ip" });
    const accountRef = (await deriveAccountRef(PHONE, "phone-ref-secret"))!;
    expect((await state.env.OTP_GUARD.object(`acct:${accountRef}`).lockState()).failures).toBe(0);
  });

  it("otp-guard.VERIFY_IP.2 correct guesses do not count against the address", async () => {
    for (let i = 0; i < 35; i++) {
      const phone = `1555555${String(i).padStart(4, "0")}`;
      await extSend(post("/ext-auth/send-otp", { phone }, `198.51.100.${i}`));
      expect((await extGuess(lastCode(), IP, phone)).status).toBe(200);
    }
  });
});

describe("otp-guard.STORE.4 without the binding", () => {
  it("send and verify fail closed", async () => {
    delete state.env.OTP_GUARD;
    const send = await extSend(post("/ext-auth/send-otp", { phone: PHONE }));
    expect(send.status).toBe(500);
    expect(sent).toHaveLength(0);
    const verify = await extGuess("123456");
    expect(verify.status).toBe(500);
  });
});
