/**
 * api-mode (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — the HTTP routes end to end: approval links and app
 * requests, management with the extension's JWT, the token endpoint, DPoP-checked tool calls, the owner-only flag, and
 * the call's road through the ledger and relay room. Keys are made at runtime.
 */
import { Hono } from "hono";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVE_TARGET, apiModeOnForAccount, createAppLink, executeApiTool, registerApiModeRoutes } from "./api-mode";
import { deriveAccountRef } from "./otp";
import { assertion, dpopProof, newKey, TOKEN_URL, type TestKey } from "./test-support/api-signer";
import { fakeApiKeysNamespace } from "./test-support/fake-api-keys";
import { FakeKV } from "./test-support/fake-kv";
import type { Env } from "./types";

const JWT_SECRET = "test-jwt-secret-test-jwt-secret-32";
const PHONE_REF_SECRET = "test-phone-ref-secret";
const OWNER = "17374202658";
const OWNER2 = "17373427172";
const OTHER = "5491100000000";
const BASE = "https://mcp.kaptionai.com";
const TOOL = `${BASE}/api/v1/tools/get_analytics`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 3, 12));
});
afterEach(() => vi.useRealTimers());

function jwtFor(phone: string) {
  return new SignJWT({ phoneNumber: phone }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(JWT_SECRET));
}

function setup(overrides: Partial<Env> = {}, features: Record<string, boolean> | null = null) {
  const execute = vi.fn(async (_env: Env, _ref: string, _client: string, tool: string, _args: Record<string, unknown>) => ({ status: 200, outcome: "ok", body: { ok: true, tool, result: { hello: "world" } } }));
  const app = new Hono<{ Bindings: Env }>();
  registerApiModeRoutes(app, { execute: execute as never, features: async () => features });
  const env = {
    JWT_SECRET,
    PHONE_REF_SECRET,
    OAUTH_KV: new FakeKV(),
    API_KEYS: fakeApiKeysNamespace(),
    API_MODE_PHONES: `${OWNER},${OWNER2}`,
    API_MODE_WRITE_PHONES: `${OWNER},${OWNER2}`,
    ...overrides,
  } as unknown as Env;
  const request = (path: string, init: RequestInit & { ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", init.ip ?? "203.0.113.7");
    return app.request(path.startsWith("http") ? path : `${BASE}${path}`, { ...init, headers }, env);
  };
  const manage = async (path: string, init: RequestInit = {}, phone = OWNER) =>
    request(path, { ...init, headers: { Authorization: `Bearer ${await jwtFor(phone)}`, "Content-Type": "application/json", ...(init.headers as Record<string, string>) } });
  const accessOn = (phone = OWNER) => manage("/ext/api-apps/access", { method: "PUT", body: JSON.stringify({ on: true }) }, phone);
  const createApp = async (body: Record<string, unknown>, phone = OWNER) => manage("/ext/api-apps", { method: "POST", body: JSON.stringify(body) }, phone);
  /** A key app with access on: client id and key. */
  const keyApp = async (body: Record<string, unknown> = {}) => {
    await accessOn();
    const key = await newKey();
    const res = await createApp({ name: "Dashboard", public_key: key.publicJwk, ...body });
    const { app } = (await res.json()) as { app: { clientId: string } };
    return { key, clientId: app.clientId };
  };
  const mint = async (clientId: string, key: TestKey, dpopKey: TestKey | null, opts: { ip?: string; url?: string; extra?: Record<string, string> } = {}) => {
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: await assertion(key, clientId),
      ...opts.extra,
    });
    return request(opts.url ?? "/api/v1/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(dpopKey ? { DPoP: await dpopProof(dpopKey, "POST", TOKEN_URL) } : {}) },
      body: form.toString(),
      ip: opts.ip,
    });
  };
  /** A key app, a DPoP key and a minted token. */
  const ready = async (body: Record<string, unknown> = {}) => {
    const made = await keyApp(body);
    const dpopKey = await newKey();
    const res = await mint(made.clientId, made.key, dpopKey);
    const token = ((await res.json()) as { access_token: string }).access_token;
    return { ...made, dpopKey, token };
  };
  const call = async (token: string, dpopKey: TestKey, tool = "get_analytics", body = "{}", ip?: string, method = "POST") => {
    const url = method === "GET" ? `${BASE}/api/v1/tools` : `${BASE}/api/v1/tools/${tool}`;
    return request(url, { method, headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(dpopKey, method, url, { token }) }, ...(method === "POST" ? { body } : {}), ip });
  };
  return { app, env, execute, request, manage, accessOn, createApp, keyApp, mint, ready, call };
}

describe("api-mode flag", () => {
  it("api-mode.FLAG.1, api-mode.FLAG.3 — a phone outside API_MODE_PHONES gets 404 on every management route", async () => {
    const { manage } = setup();
    for (const [path, method] of [["/ext/api-apps", "GET"], ["/ext/api-apps", "POST"], ["/ext/api-apps/access", "PUT"], ["/ext/api-apps/audit", "GET"], ["/ext/api-apps/requests/AAAAAAAAAAAAAAAAAAAAAA", "GET"]]) {
      expect((await manage(path, { method, ...(method !== "GET" ? { body: "{}" } : {}) }, OTHER)).status).toBe(404);
    }
  });

  it("api-mode.FLAG.1 — unset list: API mode is off for everyone, public request routes included", async () => {
    const { manage, request } = setup({ API_MODE_PHONES: "" });
    expect((await manage("/ext/api-apps")).status).toBe(404);
    expect((await request("/api/v1/app-requests", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await request("/api/approve/AAAAAAAAAAAAAAAAAAAAAA")).status).toBe(404);
  });

  it("api-mode.FLAG.2 — tokens of an account the list no longer names stop at once (403 api_mode_off)", async () => {
    const { ready, call, env } = setup();
    const { token, dpopKey } = await ready();
    (env as { API_MODE_PHONES: string }).API_MODE_PHONES = OWNER2;
    const res = await call(token, dpopKey);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("api_mode_off");
  });

  it("api-mode.FLAG.2 — the account check matches the listed phone's account reference only", async () => {
    const env = { API_MODE_PHONES: OWNER, PHONE_REF_SECRET } as Env;
    expect(await apiModeOnForAccount(env, (await deriveAccountRef(OWNER, PHONE_REF_SECRET))!)).toBe(true);
    expect(await apiModeOnForAccount(env, (await deriveAccountRef(OTHER, PHONE_REF_SECRET))!)).toBe(false);
  });
});

describe("api-mode management", () => {
  it("api-mode.SWITCH.1-2 — off by default; only the extension's JWT turns it on", async () => {
    const { manage, request, accessOn } = setup();
    expect((await request("/ext/api-apps/access")).status).toBe(401);
    expect(await (await manage("/ext/api-apps/access")).json()).toMatchObject({ on: false });
    expect((await accessOn()).status).toBe(200);
    expect(await (await manage("/ext/api-apps")).json()).toMatchObject({ apps: [], access: { on: true } });
  });

  it("api-mode.APP.4, api-mode.CREATE.4 — a secret is answered once, uncached; the list never shows it", async () => {
    const { manage, accessOn, createApp } = setup();
    await accessOn();
    const res = await createApp({ name: "Sheets", credential: "secret" });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { clientSecret: string; app: { clientId: string } };
    expect(body.clientSecret).toMatch(/^kak_/);
    const list = await (await manage("/ext/api-apps")).text();
    expect(list).toContain(body.app.clientId);
    expect(list).not.toContain(body.clientSecret);
  });

  it("api-mode.STORE.2 — the client id is indexed to its account in KV", async () => {
    const { keyApp, env } = setup();
    const { clientId } = await keyApp();
    expect(await env.OAUTH_KV.get(`apiapp:${clientId}`)).toBe(await deriveAccountRef(OWNER, PHONE_REF_SECRET));
  });

  it("api-mode.REVOKE.1-2 — another account cannot revoke an app; the owner's revoke kills live tokens", async () => {
    const { ready, manage, call } = setup();
    const { clientId, token, dpopKey } = await ready();
    expect((await manage(`/ext/api-apps/${clientId}`, { method: "DELETE" }, OWNER2)).status).toBe(404);
    expect((await call(token, dpopKey)).status).toBe(200);
    expect((await manage(`/ext/api-apps/${clientId}`, { method: "DELETE" })).status).toBe(200);
    expect((await call(token, dpopKey)).status).toBe(401);
  });

  it("api-mode.AUDIT.1, api-mode.AUDIT.3 — calls and token requests are in the log the owner reads (no arguments, no token)", async () => {
    const { ready, call, manage } = setup();
    const { clientId, token, dpopKey } = await ready();
    await call(token, dpopKey, "get_analytics", JSON.stringify({ section: "secret-ish" }));
    const { entries } = (await (await manage(`/ext/api-apps/audit?app=${clientId}`)).json()) as { entries: Record<string, unknown>[] };
    expect(entries.map((e) => e.tool)).toEqual(["get_analytics", "token"]);
    expect(entries[0]).toMatchObject({ clientId, outcome: "ok", ip: "203.0.113.7" });
    expect(JSON.stringify(entries)).not.toContain("secret-ish");
    expect(JSON.stringify(entries)).not.toContain(token);
  });

  it("api-mode.SWITCH.3 — switching off stops calls without deleting apps; on again they work", async () => {
    const { ready, call, manage } = setup();
    const { token, dpopKey } = await ready();
    await manage("/ext/api-apps/access", { method: "PUT", body: JSON.stringify({ on: false }) });
    const off = await call(token, dpopKey);
    expect(off.status).toBe(403);
    expect(((await off.json()) as { code: string }).code).toBe("api_access_off");
    await manage("/ext/api-apps/access", { method: "PUT", body: JSON.stringify({ on: true }) });
    expect((await call(token, dpopKey)).status).toBe(200);
  });
});

describe("api-mode token endpoint", () => {
  it("api-mode.TOKEN.1, api-mode.TOKEN.8, api-mode.SESSION.2, api-mode.SECURITY.2 — DPoP-bound token, no refresh token, no-store, no CORS", async () => {
    const { keyApp, mint } = setup();
    const { clientId, key } = await keyApp();
    const res = await mint(clientId, key, await newKey());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ token_type: "DPoP", expires_in: 900, scope: "read" });
    expect(Object.keys(body).sort()).toEqual(["access_token", "expires_in", "scope", "token_type"]);
  });

  it("api-mode.TOKEN.1 — only grant_type=client_credentials, form-encoded", async () => {
    const { request } = setup();
    const bad = await request("/api/v1/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=password" });
    expect(await bad.json()).toMatchObject({ error: "unsupported_grant_type" });
    const json = await request("/api/v1/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(await json.json()).toMatchObject({ error: "invalid_request" });
  });

  it("api-mode.TOKEN.11 — unknown client id and wrong key answer the same invalid_client (401)", async () => {
    const { keyApp, mint } = setup();
    const { clientId, key } = await keyApp();
    const unknown = await mint("kapp_ZZZZZZZZZZZZZZZZ", key, await newKey());
    const wrong = await mint(clientId, await newKey(), await newKey());
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual(await wrong.json());
  });

  it("api-mode.TOKEN.4, api-mode.TOKEN.7 — client_secret_basic works; a secret app with no IP binding may take a Bearer token", async () => {
    const { accessOn, createApp, request, execute } = setup();
    await accessOn();
    const { app, clientSecret } = (await (await createApp({ name: "No-code", credential: "secret" })).json()) as { app: { clientId: string }; clientSecret: string };
    const res = await request("/api/v1/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa(`${app.clientId}:${clientSecret}`)}` },
      body: "grant_type=client_credentials",
    });
    const body = (await res.json()) as { access_token: string; token_type: string };
    expect(body.token_type).toBe("Bearer");
    const called = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${body.access_token}` }, body: "{}" });
    expect(called.status).toBe(200);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("api-mode.SECURITY.1 — a credential in the token URL is refused (credential_in_url)", async () => {
    const { keyApp, mint } = setup();
    const { clientId, key } = await keyApp();
    const res = await mint(clientId, key, await newKey(), { url: "/api/v1/oauth/token?client_secret=kak_x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "credential_in_url" });
  });

  it("api-mode.IP.2-3 — a bound app mints only from inside its range", async () => {
    const { keyApp, mint } = setup();
    const { clientId, key } = await keyApp({ ips: ["198.51.100.0/24"] });
    expect((await mint(clientId, key, await newKey())).status).toBe(403);
    expect((await mint(clientId, key, await newKey(), { ip: "198.51.100.3" })).status).toBe(200);
  });

  it("api-mode.DPOP.5 — with API_DPOP_NONCE on, the first try is told the nonce and the retry passes", async () => {
    const { keyApp, request } = setup({ API_DPOP_NONCE: "on" });
    const { clientId, key } = await keyApp();
    const dpopKey = await newKey();
    const send = async (nonce?: string) =>
      request("/api/v1/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", DPoP: await dpopProof(dpopKey, "POST", TOKEN_URL, nonce ? { payload: { nonce } } : {}) },
        body: new URLSearchParams({ grant_type: "client_credentials", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: await assertion(key, clientId) }).toString(),
      });
    const first = await send();
    expect(first.status).toBe(400);
    expect(await first.json()).toMatchObject({ error: "use_dpop_nonce" });
    const nonce = first.headers.get("DPoP-Nonce")!;
    expect(nonce).toBeTruthy();
    expect((await send(nonce)).status).toBe(200);
  });
});

describe("api-mode logs", () => {
  it("api-mode.SECURITY.4, api-mode.CREDITS.6 — minting and calling log no token, assertion, proof or secret; minting is not charged", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" "))),
    );
    try {
      const { ready, call, execute } = setup();
      const { token, dpopKey } = await ready();
      expect(execute).not.toHaveBeenCalled();
      await call(token, dpopKey);
      const all = logged.join("\n");
      expect(all).not.toContain(token);
      expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\./);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe("api-mode tool calls", () => {
  it("api-mode.CALL.1, api-mode.CREDITS.1 — a good token + proof runs the tool with the JSON arguments on the app's connection", async () => {
    const { ready, call, execute } = setup();
    const { token, dpopKey, clientId } = await ready();
    const res = await call(token, dpopKey, "get_analytics", JSON.stringify({ section: "community_changes" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, tool: "get_analytics", result: { hello: "world" } });
    expect(execute.mock.calls[0].slice(2)).toEqual([clientId, "get_analytics", { section: "community_changes" }]);
  });

  it("api-mode.DPOP.4 — the token alone (as Bearer, or without a proof) is refused 401 with a DPoP challenge", async () => {
    const { ready, request, execute } = setup();
    const { token } = await ready();
    for (const headers of [{ Authorization: `Bearer ${token}` }, { Authorization: `DPoP ${token}` }]) {
      const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers, body: "{}" });
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toMatch(/^DPoP error="invalid_(token|dpop_proof)"/);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("api-mode.DPOP.3 — a replayed call (same proof) is refused", async () => {
    const { ready, request } = setup();
    const { token, dpopKey } = await ready();
    const headers = { Authorization: `DPoP ${token}`, DPoP: await dpopProof(dpopKey, "POST", TOOL, { token }) };
    expect((await request(TOOL, { method: "POST", headers, body: "{}" })).status).toBe(200);
    expect((await request(TOOL, { method: "POST", headers, body: "{}" })).status).toBe(401);
  });

  it("api-mode.CALL.3 — missing, malformed and unknown tokens all answer the same 401", async () => {
    const { request } = setup();
    const answers = [];
    for (const auth of [undefined, "DPoP nope", `DPoP kat_${"A".repeat(43)}`]) {
      const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers: auth ? { Authorization: auth } : {}, body: "{}" });
      expect(res.status).toBe(401);
      answers.push(await res.json());
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("api-mode.SECURITY.1 — a token in the URL is refused before anything else", async () => {
    const { ready, request, execute } = setup();
    const { token } = await ready();
    const res = await request(`/api/v1/tools/get_analytics?access_token=${token}`, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("credential_in_url");
    expect(execute).not.toHaveBeenCalled();
  });

  it("api-mode.SECURITY.2 — token and tool answers carry no CORS headers; a preflight gets none either", async () => {
    const { ready, call, request } = setup();
    const { token, dpopKey } = await ready();
    const res = await call(token, dpopKey);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const pre = await request("/api/v1/tools/get_analytics", { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
    expect(pre.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("api-mode.IP.3 — a bound app's call from another address gets 403 and the tool never runs", async () => {
    const { keyApp, mint, call, execute } = setup();
    const { clientId, key } = await keyApp({ ips: ["198.51.100.0/24"] });
    const dpopKey = await newKey();
    const { access_token } = (await (await mint(clientId, key, dpopKey, { ip: "198.51.100.8" })).json()) as { access_token: string };
    expect((await call(access_token, dpopKey, "get_analytics", "{}", "203.0.113.7")).status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
    expect((await call(access_token, dpopKey, "get_analytics", "{}", "198.51.100.9")).status).toBe(200);
  });

  it("api-mode.SCOPES.4 — a read app cannot call a sending tool (403 insufficient_scope), before WhatsApp", async () => {
    const { ready, call, execute } = setup();
    const { token, dpopKey } = await ready();
    const res = await call(token, dpopKey, "send_message", JSON.stringify({ to: "x", text: "hi" }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("insufficient_scope");
    expect(execute).not.toHaveBeenCalled();
  });

  it("api-mode.CALL.10 — an unknown tool answers 404 after the token is checked", async () => {
    const { ready, call, request, execute } = setup();
    const { token, dpopKey } = await ready();
    expect((await request("/api/v1/tools/not_a_tool", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call(token, dpopKey, "not_a_tool")).status).toBe(404);
    expect(execute).not.toHaveBeenCalled();
  });

  it("api-mode.CALL.10 — a gated tool the account's MCP does not serve (no extension features) answers 404", async () => {
    const { ready, call } = setup();
    const { token, dpopKey } = await ready({ scopes: ["read", "manage"] });
    expect((await call(token, dpopKey, "get_kaption_settings")).status).toBe(404);
  });

  it("api-mode.CALL.5, api-mode.CALL.10, api-mode.SCOPES.3 — the tool list is the MCP's own, filtered by scopes and the app's tools", async () => {
    const { ready, call } = setup();
    const all = await ready();
    const { tools } = (await (await call(all.token, all.dpopKey, "", "", undefined, "GET")).json()) as { tools: { name: string; readOnly: boolean; scope: string; inputSchema: unknown }[] };
    expect(tools.length).toBeGreaterThan(10);
    expect(tools.every((t) => t.readOnly && t.scope === "read")).toBe(true);
    expect(tools.map((t) => t.name)).toContain("list_contacts");
    // Gated like the MCP: without the extension's channels_communities feature the community tools are not served.
    expect(tools.map((t) => t.name)).not.toContain("list_communities");
    expect(tools.map((t) => t.name)).not.toContain("send_message");
    expect(tools[0].inputSchema).toMatchObject({ type: "object" });
    const narrow = await ready({ tools: ["get_analytics"] });
    const listed = (await (await call(narrow.token, narrow.dpopKey, "", "", undefined, "GET")).json()) as { tools: { name: string }[] };
    expect(listed.tools.map((t) => t.name)).toEqual(["get_analytics"]);
  });

  it("api-mode.CALL.10 — with the extension's feature on, the gated tool is listed and callable, like on the MCP", async () => {
    const { ready, call, execute } = setup({}, { channels_communities: true });
    const { token, dpopKey } = await ready();
    const { tools } = (await (await call(token, dpopKey, "", "", undefined, "GET")).json()) as { tools: { name: string }[] };
    expect(tools.map((t) => t.name)).toContain("list_communities");
    expect((await call(token, dpopKey, "list_communities")).status).toBe(200);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("api-mode.CALL.1 — arguments must be a JSON object of at most 64 KB", async () => {
    const { ready, call } = setup();
    const { token, dpopKey } = await ready();
    expect((await call(token, dpopKey, "get_analytics", "[1]")).status).toBe(400);
    expect((await call(token, dpopKey, "get_analytics", "{")).status).toBe(400);
    expect((await call(token, dpopKey, "get_analytics", JSON.stringify({ q: "x".repeat(70_000) }))).status).toBe(413);
  });
});

describe("api-mode app requests and approval links", () => {
  async function ask(request: ReturnType<typeof setup>["request"], body: Record<string, unknown>, ip?: string) {
    return request("/api/v1/app-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ip });
  }

  it("api-mode.LINK.2, api-mode.LINK.7 — a program asks, the owner approves with narrowing, the program polls its client id and works", async () => {
    const { request, manage, accessOn, mint, call } = setup();
    await accessOn();
    const key = await newKey();
    const res = await ask(request, { name: "Agent dashboard", scopes: ["read", "send"], public_key: key.publicJwk, lifetime: "7d" });
    expect(res.status).toBe(201);
    const asked = (await res.json()) as { request_id: string; approve_url: string; match_code: string; expires_in: number };
    expect(asked).toMatchObject({ expires_in: 900, approve_url: `${BASE}/api/approve/${asked.request_id}` });
    expect(asked.match_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(await (await request(`/api/v1/app-requests/${asked.request_id}`)).json()).toMatchObject({ status: "pending" });

    const screen = (await (await manage(`/ext/api-apps/requests/${asked.request_id}`)).json()) as Record<string, unknown>;
    expect(screen).toMatchObject({ name: "Agent dashboard", origin: "program", matchCode: asked.match_code, scopes: ["read", "send"], lifetime: "7d", hasPublicKey: true, accessOn: true });

    const approved = await manage(`/ext/api-apps/requests/${asked.request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve", scopes: ["read"], lifetime: "24h" }) });
    expect(approved.status).toBe(201);
    const poll = (await (await request(`/api/v1/app-requests/${asked.request_id}`)).json()) as { status: string; client_id: string };
    expect(poll.status).toBe("approved");
    expect(Object.keys(poll).sort()).toEqual(["client_id", "status"]);

    const dpopKey = await newKey();
    const minted = (await (await mint(poll.client_id, key, dpopKey)).json()) as { access_token: string; scope: string };
    expect(minted.scope).toBe("read");
    expect((await call(minted.access_token, dpopKey)).status).toBe(200);
  });

  it("api-mode.LINK.3 — a request is approved at most once", async () => {
    const { request, manage, accessOn } = setup();
    await accessOn();
    await accessOn(OWNER2);
    const key = await newKey();
    const { request_id } = (await (await ask(request, { name: "x", public_key: key.publicJwk })).json()) as { request_id: string };
    expect((await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(201);
    const second = await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) }, OWNER2);
    expect(second.status).toBe(409);
    expect((await (await manage("/ext/api-apps", {}, OWNER2)).json()) as { apps: unknown[] }).toMatchObject({ apps: [] });
  });

  it("api-mode.LINK.7 — decline tells the program denied and creates nothing", async () => {
    const { request, manage, accessOn } = setup();
    await accessOn();
    const key = await newKey();
    const { request_id } = (await (await ask(request, { name: "x", public_key: key.publicJwk })).json()) as { request_id: string };
    expect((await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "decline" }) })).status).toBe(200);
    expect(await (await request(`/api/v1/app-requests/${request_id}`)).json()).toEqual({ status: "denied" });
    expect(((await (await manage("/ext/api-apps")).json()) as { apps: unknown[] }).apps).toEqual([]);
  });

  it("api-mode.LINK.3 — after 15 minutes the request is expired and cannot be approved", async () => {
    const { request, manage, accessOn } = setup();
    await accessOn();
    const key = await newKey();
    const { request_id } = (await (await ask(request, { name: "x", public_key: key.publicJwk })).json()) as { request_id: string };
    vi.setSystemTime(Date.now() + 15 * 60_000);
    expect(await (await request(`/api/v1/app-requests/${request_id}`)).json()).toEqual({ status: "expired" });
    expect((await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(410);
  });

  it("api-mode.LINK.6 — an approval that widens is refused and the request stays approvable", async () => {
    const { request, manage, accessOn } = setup();
    await accessOn();
    const key = await newKey();
    const { request_id } = (await (await ask(request, { name: "x", scopes: ["read"], public_key: key.publicJwk })).json()) as { request_id: string };
    const wide = await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve", scopes: ["read", "send"] }) });
    expect(wide.status).toBe(400);
    expect(((await wide.json()) as { code: string }).code).toBe("cannot_widen");
    expect((await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(201);
  });

  it("api-mode.LINK.8, api-mode.SWITCH.1 — with API access off the approval is refused and can be retried after turning it on", async () => {
    const { request, manage, accessOn } = setup();
    const key = await newKey();
    const { request_id } = (await (await ask(request, { name: "x", public_key: key.publicJwk })).json()) as { request_id: string };
    const off = await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) });
    expect(((await off.json()) as { code: string }).code).toBe("api_access_off");
    await accessOn();
    expect((await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(201);
  });

  it("api-mode.LINK.1, api-mode.LINK.4 — an MCP link is bound to its account: only it sees and approves it; no secret in it", async () => {
    const { env, manage, accessOn } = setup();
    await accessOn();
    await accessOn(OWNER2);
    const key = await newKey();
    const ownerRef = (await deriveAccountRef(OWNER, PHONE_REF_SECRET))!;
    const link = await createAppLink(env, ownerRef, { name: "From Claude", scopes: ["read"], public_key: key.publicJwk });
    if ("ok" in link) throw new Error(link.code);
    expect(Object.keys(link).sort()).toEqual(["approve_url", "expires_in", "match_code", "request_id"]);
    expect((await manage(`/ext/api-apps/requests/${link.request_id}`, {}, OWNER2)).status).toBe(404);
    expect((await manage(`/ext/api-apps/requests/${link.request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) }, OWNER2)).status).toBe(404);
    const screen = (await (await manage(`/ext/api-apps/requests/${link.request_id}`)).json()) as { origin: string };
    expect(screen.origin).toBe("mcp");
    expect((await manage(`/ext/api-apps/requests/${link.request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) })).status).toBe(201);
  });

  it("api-mode.LINK.1 — an account outside the flag cannot make links", async () => {
    const { env } = setup();
    const link = await createAppLink(env, (await deriveAccountRef(OTHER, PHONE_REF_SECRET))!, { name: "x" });
    expect(link).toMatchObject({ ok: false, code: "api_mode_off" });
  });

  it("api-mode.LINK.4 — /api/approve/<id> redirects into WhatsApp Web's approval fragment", async () => {
    const { request } = setup();
    const res = await request("/api/approve/AAAAAAAAAAAAAAAAAAAAAA");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${APPROVE_TARGET}AAAAAAAAAAAAAAAAAAAAAA`);
    expect((await request("/api/approve/short")).status).toBe(404);
  });

  it("api-mode.LINK.2 — requests are rate limited per address", async () => {
    const { request } = setup();
    const key = await newKey();
    for (let i = 0; i < 10; i++) expect((await ask(request, { name: `x${i}`, public_key: key.publicJwk }, "192.0.2.1")).status).toBe(201);
    expect((await ask(request, { name: "x", public_key: key.publicJwk }, "192.0.2.1")).status).toBe(429);
    expect((await ask(request, { name: "x", public_key: key.publicJwk }, "192.0.2.2")).status).toBe(201);
  });
});

describe("api-mode call road (executeApiTool)", () => {
  function roadEnv(opts: { room?: { result?: unknown; error?: string }; ledger?: "off" | { refuse?: boolean } } = {}) {
    const recorded: unknown[] = [];
    const roomCalls: unknown[] = [];
    const room = {
      meteringPhone: async () => OWNER,
      handleMcpRequestSettled: async (method: string, params: unknown, extra: unknown) => {
        roomCalls.push({ method, params, extra });
        return opts.room?.error ? { ok: false, message: opts.room.error, code: null } : { ok: true, result: opts.room?.result ?? { rows: 1 } };
      },
    };
    const ledger = {
      cloudBegin: async () => (opts.ledger && opts.ledger !== "off" && opts.ledger.refuse ? { state: "refused", reserved: false, plan: { message: "Out of credits." }, use: null } : { state: "run", reserved: true, plan: null, use: null }),
      record: async (cells: unknown[], options: unknown) => {
        recorded.push({ cells, options });
        return { accepted: 1, duplicate: false };
      },
      use: vi.fn(async () => ({ ok: true })),
    };
    const env = {
      RELAY_ROOM: { idFromName: (n: string) => n, get: () => room },
      USAGE_LEDGER: { idFromName: (n: string) => n, get: () => ledger },
      USAGE_LEDGER_ENABLED: opts.ledger === "off" ? "off" : "on",
      OAUTH_KV: new FakeKV(),
      DISABLED_FULL_GATING_PHONES: "",
    } as unknown as Env;
    return { env, recorded, roomCalls, ledger };
  }
  const CLIENT = "kapp_ABCDEFGH12345678";

  it("api-mode.CREDITS.1 — a call is relayed as the extension's call and recorded on connection api-<client id>, app API", async () => {
    const { env, recorded, roomCalls } = roadEnv();
    const answer = await executeApiTool(env, "acct_x", CLIENT, "list_communities", { limit: 5 });
    expect(answer).toMatchObject({ status: 200, outcome: "ok", body: { ok: true, result: { rows: 1 } } });
    expect(roomCalls[0]).toMatchObject({ method: "manage_communities", params: { limit: 5, action: "list" } });
    const { cells, options } = recorded[0] as { cells: Record<string, unknown>[]; options: Record<string, unknown> };
    expect(cells[0]).toMatchObject({ path: "cloud", connection: `api-${CLIENT}`, app: "API", tool: "manage_communities", outcome: "ok", calls: 1 });
    expect(options.reservation).toMatch(/^api:/);
  });

  it("api-mode.CREDITS.2 — past the plan's credits the call is refused (429) and never reaches WhatsApp", async () => {
    const { env, roomCalls, recorded } = roadEnv({ ledger: { refuse: true } });
    const answer = await executeApiTool(env, "acct_x", CLIENT, "get_analytics", {});
    expect(answer).toMatchObject({ status: 429, outcome: "refused", body: { code: "credits_exhausted", detail: "Out of credits." } });
    expect(roomCalls).toEqual([]);
    expect((recorded[0] as { cells: { outcome: string }[] }).cells[0].outcome).toBe("refused");
  });

  it("api-mode.CALL.8, api-mode.CREDITS.2 — WhatsApp not connected answers 503 whatsapp_offline and gives the reservation back", async () => {
    const { env, ledger } = roadEnv({ room: { error: "Extension not connected" } });
    const answer = await executeApiTool(env, "acct_x", CLIENT, "get_analytics", {});
    expect(answer).toMatchObject({ status: 503, outcome: "offline", body: { code: "whatsapp_offline" } });
    expect(ledger.use).toHaveBeenCalledWith(expect.objectContaining({ change: "refund" }));
  });

  it("api-mode.CREDITS.4 — while the overage meter is on, API calls are refused rather than run unmetered", async () => {
    const { env, roomCalls } = roadEnv();
    (env as { MCP_OVERAGE_LEDGER?: string }).MCP_OVERAGE_LEDGER = "on";
    expect(await executeApiTool(env, "acct_x", CLIENT, "get_analytics", {})).toMatchObject({ status: 503, body: { code: "metering_unavailable" } });
    expect(roomCalls).toEqual([]);
  });

  it("api-mode.CREDITS.1 — with the ledger switched off the call still runs (nothing recorded)", async () => {
    const { env, recorded } = roadEnv({ ledger: "off" });
    expect((await executeApiTool(env, "acct_x", CLIENT, "get_analytics", {})).status).toBe(200);
    expect(recorded).toEqual([]);
  });
});

describe("api-mode.SCOPES.9 read only for accounts outside API_MODE_WRITE_PHONES", () => {
  const customer = () => setup({ API_MODE_PHONES: `${OWNER},${OWNER2},${OTHER}`, API_MODE_WRITE_PHONES: `${OWNER},${OWNER2}` });

  it("the management answers say which scopes the account can give", async () => {
    const { manage } = customer();
    expect(await (await manage("/ext/api-apps/access", {}, OTHER)).json()).toMatchObject({ scopesAvailable: ["read"] });
    expect(await (await manage("/ext/api-apps", {}, OTHER)).json()).toMatchObject({ scopesAvailable: ["read"] });
    expect(await (await manage("/ext/api-apps/access", {}, OWNER)).json()).toMatchObject({ scopesAvailable: ["read", "send", "manage"] });
  });

  it("creating an app with send or manage is refused (403 scope_not_available); read works", async () => {
    const { accessOn, createApp } = customer();
    await accessOn(OTHER);
    const key = await newKey();
    for (const scopes of [["read", "send"], ["manage"]]) {
      const res = await createApp({ name: "Dashboard", public_key: key.publicJwk, scopes }, OTHER);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "scope_not_available" });
    }
    expect((await createApp({ name: "Dashboard", public_key: key.publicJwk }, OTHER)).status).toBe(201);
    expect((await createApp({ name: "Dashboard 2", public_key: (await newKey()).publicJwk, scopes: ["read"] }, OTHER)).status).toBe(201);
    await accessOn(OWNER);
    expect((await createApp({ name: "Owner app", public_key: (await newKey()).publicJwk, scopes: ["read", "send"] }, OWNER)).status).toBe(201);
  });

  it("approving a link that asks for send is refused unless narrowed to read, and the link stays usable", async () => {
    const { accessOn, manage, request } = customer();
    await accessOn(OTHER);
    const key = await newKey();
    const asked = await request("/api/v1/app-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Bot", scopes: ["read", "send"], public_key: key.publicJwk }) });
    expect(asked.status).toBe(201);
    const { request_id } = (await asked.json()) as { request_id: string };
    const view = (await (await manage(`/ext/api-apps/requests/${request_id}`, {}, OTHER)).json()) as { scopesAvailable: string[] };
    expect(view.scopesAvailable).toEqual(["read"]);
    const wide = await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve" }) }, OTHER);
    expect(wide.status).toBe(403);
    expect(await wide.json()).toMatchObject({ code: "scope_not_available" });
    const narrow = await manage(`/ext/api-apps/requests/${request_id}`, { method: "POST", body: JSON.stringify({ decision: "approve", scopes: ["read"] }) }, OTHER);
    expect(narrow.status).toBe(201);
  });
});
