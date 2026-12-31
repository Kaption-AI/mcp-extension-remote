/**
 * otp-guard.ACCOUNT.8 — Kaption's internal services can read and clear an account's sign-in lock (POST /admin/otp-guard,
 * Bearer internal API key), through createFetchHandler.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("./claude-directory-mcp", () => ({ ClaudeDirectoryMCP: { serve: () => ({ fetch: async () => new Response("directory") }) } }));
vi.mock("./relay-mcp", () => ({
  RelayMCP: {
    serveSSE: () => ({ fetch: async () => new Response("sse") }),
    serve: () => ({ fetch: async () => new Response("mcp") }),
  },
}));
vi.mock("./relay-room", () => ({ RelayRoom: class RelayRoom {} }));
vi.mock("./deployment-chain", () => ({ DeploymentChainDO: class DeploymentChainDO {} }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: {} }) }));

import { createFetchHandler } from "./index";
import { deriveAccountRef } from "./otp";
import { FakeKV } from "./test-support/fake-kv";
import { fakeOtpGuardNamespace } from "./test-support/fake-otp-guard";

const PHONE = "15555550123";

async function setup() {
  const guard = fakeOtpGuardNamespace();
  const env = { OAUTH_KV: new FakeKV(), OTP_GUARD: guard, INTERNAL_API_KEY: "internal-api-key", PHONE_REF_SECRET: "phone-ref-secret" };
  const handler = createFetchHandler({ fetch: async () => new Response("next") } as any);
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
  const call = (body: unknown, key = "internal-api-key") =>
    handler(
      new Request("https://mcp.kaptionai.com/admin/otp-guard", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      }),
      env as any,
      ctx,
    );
  const account = guard.object(`acct:${(await deriveAccountRef(PHONE, "phone-ref-secret"))!}`);
  return { call, account };
}

describe("otp-guard.ACCOUNT.8 /admin/otp-guard", () => {
  it("otp-guard.ACCOUNT.8 refuses without the internal key", async () => {
    const { call } = await setup();
    expect((await call({ phone: PHONE, clear: true }, "nope")).status).toBe(401);
  });

  it("otp-guard.ACCOUNT.8 reads, then clears, a locked account", async () => {
    const { call, account } = await setup();
    await account.send("send", "111111");
    for (let i = 0; i < 5; i++) await account.verify("000000");
    await account.send("send", "222222");
    for (let i = 0; i < 5; i++) await account.verify("000000");

    const read = await call({ phone: `+${PHONE}` });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ before: { lockedForSeconds: 3600, level: 1 }, after: { lockedForSeconds: 3600 }, cleared: false });

    const cleared = await call({ phone: PHONE, clear: true });
    expect(await cleared.json()).toMatchObject({ before: { lockedForSeconds: 3600 }, after: { lockedForSeconds: 0, level: 0, failures: 0 }, cleared: true });
    expect((await account.send("send", "333333")).ok).toBe(true);
  });
});
