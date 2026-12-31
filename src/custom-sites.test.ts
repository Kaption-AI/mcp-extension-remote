/**
 * mcp-custom-apps (Kaption-AI monorepo features/mcp/mcp-custom-apps.feature.yaml) — "Your own app or website": the
 * account's own list, its routes with the extension's session, and the sign-in gate, over the REAL OAuth library.
 */
import { SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ env: {} as any }));

vi.mock("./claude-directory-mcp", () => ({ ClaudeDirectoryMCP: { serve: () => ({ fetch: async () => new Response("directory") }) } }));
vi.mock("./relay-mcp", () => ({
  RelayMCP: { serveSSE: () => ({ fetch: async () => new Response("sse") }), serve: () => ({ fetch: async () => new Response("mcp") }) },
}));
vi.mock("./relay-room", () => ({ RelayRoom: class RelayRoom {} }));
vi.mock("./deployment-chain", () => ({ DeploymentChainDO: class DeploymentChainDO {} }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: state.env }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, delete: () => undefined, set: () => undefined }) }));

import { POST as connectCodePost } from "@/app/authorize/connect-code/route";
import { ANOTHER_APP_POLICY_KEY, AUDIT_PREFIX, resetAnotherAppPolicyCache } from "./another-app";
import { MAX_SITES, siteAllowedForPhone, siteFromInput } from "./custom-sites";
import { createFetchHandler } from "./index";
import { sealState } from "./otp";
import { fakeApiKeysNamespace } from "./test-support/fake-api-keys";
import { FakeKV } from "./test-support/fake-kv";
import { fakeOtpGuardNamespace } from "./test-support/fake-otp-guard";
import type { Env } from "./types";

const ORIGIN = "https://mcp.kaptionai.com";
const HOST = "openbot.example.com";
const REDIRECT = `https://${HOST}/oauth/callback`;
const ANA = "5491112345678";
const BIA = "5491187654321";
const SECRET = "ephemeral-state-secret";
const JWT_SECRET = "test-jwt-secret-test-jwt-secret-32";
const VERIFIER = "kaption-test-code-verifier-0123456789-abcdefghijklmnop";

beforeEach(() => resetAnotherAppPolicyCache());

function createRelay() {
  const kv = new FakeKV();
  const env = {
    OAUTH_KV: kv,
    OTP_GUARD: fakeOtpGuardNamespace(),
    API_KEYS: fakeApiKeysNamespace(),
    JWT_SECRET,
    PHONE_REF_SECRET: "phone-ref-secret",
    INTERNAL_API_KEY: "internal-api-key",
    INTERNAL_API_BASE_URL: "https://api.test",
    EPHEMERAL_STATE_SECRET: SECRET,
  } as unknown as Env;
  const pages: string[] = [];
  const handler = createFetchHandler({
    async fetch(request: Request, oauthEnv: Env) {
      state.env = oauthEnv;
      if (request.method === "POST" && new URL(request.url).pathname === "/authorize/connect-code") return connectCodePost(request);
      pages.push(request.url);
      return new Response("<html>sign in</html>", { headers: { "Content-Type": "text/html" } });
    },
  } as any);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext;
  const call = async (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("cf-connecting-ip", "198.51.100.7");
    const response = await handler(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
    await Promise.all(pending.splice(0));
    return response;
  };
  const as = async (phone: string, path: string, method = "GET", body?: unknown) => {
    const jwt = await new SignJWT({ phoneNumber: phone }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(JWT_SECRET));
    return call(path, { method, headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  };
  return { kv, env, call, as, pages };
}
type Relay = ReturnType<typeof createRelay>;

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
let codes = 0;

/** The whole sign-in from OpenBot's side, with a Kaption code of this phone. */
async function signIn(relay: Relay, phone: string, redirect = REDIRECT) {
  const registered = await relay.call("/register", post({ client_name: "Claude", redirect_uris: [redirect], token_endpoint_auth_method: "none" }));
  expect(registered.status).toBe(201);
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "s", code_challenge: challenge, code_challenge_method: "S256" });
  expect((await relay.call(`/authorize?${params}`, { headers: { accept: "text/html" } })).status).toBe(200);
  const oauthReqInfo = new URL(relay.pages.at(-1)!).searchParams.get("_oauthReqInfo");
  const code = `ABCD234${"56789"[codes++ % 5]}`;
  await relay.kv.put(`connect-code:${code}`, await sealState({ phone }, 600, SECRET), { expirationTtl: 600 });
  const response = await relay.call("/authorize/connect-code", post({ oauthReqInfo, code, trustedSite: true }));
  return { response, clientId };
}

describe("mcp-custom-apps.ADD what a person may paste", () => {
  it("mcp-custom-apps.ADD.1 any page of the app, its return address or just its name becomes the exact host", () => {
    for (const input of [HOST, ` https://${HOST} `, REDIRECT, `https://${HOST.toUpperCase()}/a?b=c#d`, `https://${HOST}:8443/x`]) {
      expect(siteFromInput(input), input).toEqual({ ok: true, host: HOST });
    }
    expect(siteFromInput(`https://www.google.com/url?q=${encodeURIComponent(REDIRECT)}&sa=D`)).toEqual({ ok: true, host: HOST });
  });
  it("mcp-custom-apps.ADD.2 anything that isn't a public https website is refused", () => {
    for (const input of [null, "", "openbot", "http://openbot.example.com", "https://user:pw@openbot.example.com", "https://127.0.0.1/x", "https://[::1]/", "javascript:alert(1)", "https://a b.com", "https://openbot.example.com.", "https://www.google.com/url?q=nope", "https://google.com", `https://${"a".repeat(3000)}.com`]) {
      expect(siteFromInput(input), String(input)).toEqual({ ok: false, code: "invalid_address" });
    }
  });
});

describe("mcp-custom-apps.API the account's list", () => {
  it("mcp-custom-apps.API.1 needs the account's Kaption session", async () => {
    const relay = createRelay();
    expect((await relay.call("/ext/custom-sites")).status).toBe(401);
    expect((await relay.call("/ext/custom-sites", post({ address: HOST }))).status).toBe(401);
    expect((await relay.call(`/ext/custom-sites/${HOST}`, { method: "DELETE" })).status).toBe(401);
  });
  it("mcp-custom-apps.STORE.1 add, add again, list and remove; only this account sees it", async () => {
    const relay = createRelay();
    const added = await relay.as(ANA, "/ext/custom-sites", "POST", { address: REDIRECT });
    expect(added.status).toBe(201);
    expect((await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST })).status).toBe(200);
    expect(await (await relay.as(ANA, "/ext/custom-sites")).json()).toMatchObject({ sites: [{ host: HOST, connected: false }], max: MAX_SITES });
    expect(await (await relay.as(BIA, "/ext/custom-sites")).json()).toMatchObject({ sites: [] });
    expect((await relay.as(ANA, `/ext/custom-sites/${HOST}`, "DELETE")).status).toBe(200);
    expect(await (await relay.as(ANA, "/ext/custom-sites")).json()).toMatchObject({ sites: [] });
  });
  it("mcp-custom-apps.STORE.2 at most MAX_SITES", async () => {
    const relay = createRelay();
    for (let i = 0; i < MAX_SITES; i += 1) expect((await relay.as(ANA, "/ext/custom-sites", "POST", { address: `a${i}.example.com` })).status).toBe(201);
    const over = await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST });
    expect(over.status).toBe(409);
    expect(await over.json()).toMatchObject({ code: "too_many_sites" });
  });
  it("mcp-custom-apps.ADD.3-4 a known app needs no entry; a host on the owner's deny list can't be added", async () => {
    const relay = createRelay();
    expect(await (await relay.as(ANA, "/ext/custom-sites", "POST", { address: "https://claude.ai/x" })).json()).toMatchObject({ code: "already_supported" });
    await relay.kv.put(ANOTHER_APP_POLICY_KEY, JSON.stringify({ mode: "owners", denyHosts: ["example.com"] }));
    resetAnotherAppPolicyCache();
    const blocked = await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: "site_blocked" });
  });
});

describe("mcp-custom-apps.GATE the sign-in", () => {
  it("mcp-custom-apps.GATE.1-2 refused until this person allows the exact host, and then only for them", async () => {
    const relay = createRelay();
    const before = await signIn(relay, ANA);
    expect(before.response.status).toBe(403);
    expect(await before.response.json()).toMatchObject({ code: "site_not_allowed", errorKey: "err.site_not_allowed" });
    await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST });
    expect((await signIn(relay, ANA)).response.status).toBe(200);
    expect((await signIn(relay, BIA)).response.status).toBe(403);
    expect((await signIn(relay, ANA, `https://evil.${HOST}/cb`)).response.status).toBe(403);
  });
  it("mcp-custom-apps.LIST.3, REMOVE.1 the connection shows the real host, and removing the site disconnects it", async () => {
    const relay = createRelay();
    await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST });
    expect((await signIn(relay, ANA)).response.status).toBe(200);
    const list = (await (await relay.as(ANA, "/ext/connections")).json()) as { connections: Array<Record<string, unknown>> };
    expect(list.connections).toEqual([expect.objectContaining({ appName: HOST, site: HOST })]);
    expect(await (await relay.as(ANA, "/ext/custom-sites")).json()).toMatchObject({ sites: [{ host: HOST, connected: true }] });
    await relay.as(ANA, `/ext/custom-sites/${HOST}`, "DELETE");
    expect(((await (await relay.as(ANA, "/ext/connections")).json()) as { connections: unknown[] }).connections).toEqual([]);
    expect((await signIn(relay, ANA)).response.status).toBe(403);
  });
  it("mcp-custom-apps.GATE.3 the owner's switch off refuses allowed sites too", async () => {
    const relay = createRelay();
    await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST });
    await relay.kv.put(ANOTHER_APP_POLICY_KEY, JSON.stringify({ mode: "off" }));
    resetAnotherAppPolicyCache();
    expect((await relay.call("/register", post({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }))).status).toBeGreaterThanOrEqual(400);
  });
  it("mcp-custom-apps.GATE.4 a failed lookup is a no", async () => {
    const API_KEYS = { idFromName: (n: string) => n, get: () => ({ listSites: async () => { throw new Error("down"); } }) } as any;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await siteAllowedForPhone({ API_KEYS, PHONE_REF_SECRET: "phone-ref-secret" } as any, ANA, HOST)).toBe(false);
    log.mockRestore();
  });
  it("mcp-custom-apps.STORE.3 adding and removing are audited, never with a phone", async () => {
    const relay = createRelay();
    await relay.as(ANA, "/ext/custom-sites", "POST", { address: HOST });
    await relay.as(ANA, `/ext/custom-sites/${HOST}`, "DELETE");
    const { keys } = await relay.kv.list({ prefix: AUDIT_PREFIX });
    const entries = keys.map((k) => relay.kv.json<Record<string, unknown>>(k.name)!);
    expect(entries.map((e) => e.event).sort()).toEqual(["site_allowed", "site_removed"]);
    expect(JSON.stringify(entries)).not.toContain(ANA);
  });
});
