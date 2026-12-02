/**
 * api-mode (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — the HTTP routes: key management with the
 * extension's JWT, tool calls with a key, the owner-only flag, and the call's road through the ledger and relay room.
 */
import { Hono } from "hono";
import { SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { apiModeOnForAccount, executeApiTool, registerApiModeRoutes } from "./api-mode";
import { deriveAccountRef } from "./otp";
import { fakeApiKeysNamespace } from "./test-support/fake-api-keys";
import { FakeKV } from "./test-support/fake-kv";
import type { Env } from "./types";

const JWT_SECRET = "test-jwt-secret-test-jwt-secret-32";
const PHONE_REF_SECRET = "test-phone-ref-secret";
const OWNER = "17374202658";
const OTHER = "5491100000000";

function jwtFor(phone: string) {
  return new SignJWT({ phoneNumber: phone }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(JWT_SECRET));
}

function setup(overrides: Partial<Env> = {}) {
  const execute = vi.fn(async (_env: Env, _ref: string, _key: string, tool: string, _args: Record<string, unknown>) => ({ status: 200, outcome: "ok", body: { ok: true, tool, result: { hello: "world" } } }));
  const app = new Hono<{ Bindings: Env }>();
  registerApiModeRoutes(app, { execute: execute as never });
  const env = {
    JWT_SECRET,
    PHONE_REF_SECRET,
    OAUTH_KV: new FakeKV(),
    API_KEYS: fakeApiKeysNamespace(),
    API_MODE_PHONES: `${OWNER},17373427172`,
    ...overrides,
  } as unknown as Env;
  const request = (path: string, init: RequestInit & { ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", init.ip ?? "203.0.113.7");
    return app.request(`https://mcp.kaptionai.com${path}`, { ...init, headers }, env);
  };
  const createKey = async (body: Record<string, unknown> = { name: "server" }, phone = OWNER) =>
    request("/ext/api-keys", { method: "POST", headers: { Authorization: `Bearer ${await jwtFor(phone)}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { app, env, execute, request, createKey };
}

describe("api-mode flag", () => {
  it("api-mode.FLAG.1, FLAG.3 — a phone outside API_MODE_PHONES gets 404 on every key route", async () => {
    const { createKey, request } = setup();
    expect((await createKey({ name: "x" }, OTHER)).status).toBe(404);
    const jwt = await jwtFor(OTHER);
    expect((await request("/ext/api-keys", { headers: { Authorization: `Bearer ${jwt}` } })).status).toBe(404);
  });

  it("api-mode.FLAG.1 — unset or empty list: API mode is off for everyone", async () => {
    const { createKey } = setup({ API_MODE_PHONES: "" });
    expect((await createKey()).status).toBe(404);
  });

  it("api-mode.FLAG.2 — keys of an account the list no longer names stop working at once (403 api_mode_off)", async () => {
    const { createKey, request, env } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    (env as { API_MODE_PHONES: string }).API_MODE_PHONES = "17373427172";
    const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("api_mode_off");
  });

  it("api-mode.FLAG.2 — the account check matches the listed phone's account reference only", async () => {
    const env = { API_MODE_PHONES: OWNER, PHONE_REF_SECRET } as Env;
    expect(await apiModeOnForAccount(env, (await deriveAccountRef(OWNER, PHONE_REF_SECRET))!)).toBe(true);
    expect(await apiModeOnForAccount(env, (await deriveAccountRef(OTHER, PHONE_REF_SECRET))!)).toBe(false);
  });
});

describe("api-mode key management", () => {
  it("api-mode.KEYS.1 — managing keys needs the extension's Kaption JWT", async () => {
    const { request } = setup();
    expect((await request("/ext/api-keys")).status).toBe(401);
    expect((await request("/ext/api-keys", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("api-mode.KEYS.4 — the secret is answered once, uncached; the list never shows it", async () => {
    const { createKey, request } = setup();
    const res = await createKey({ name: "server", ips: ["203.0.113.0/24"], expires: "24h" });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { secret: string; key: { id: string; expiresAt: number } };
    expect(body.secret).toMatch(/^kak_/);
    const list = await request("/ext/api-keys", { headers: { Authorization: `Bearer ${await jwtFor(OWNER)}` } });
    const text = await list.text();
    expect(text).toContain(body.key.id);
    expect(text).not.toContain(body.secret.split("_").pop()!);
  });

  it("api-mode.EXPIRY.3 — a permanent key is refused without confirmation", async () => {
    const { createKey } = setup();
    const res = await createKey({ name: "forever", expires: "never", ips: ["203.0.113.7"] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("permanent_not_confirmed");
  });

  it("api-mode.STORE.2 — the key id is indexed to its account in KV, with the key's lifetime", async () => {
    const { createKey, env } = setup();
    const { key } = (await (await createKey({ name: "s", expires: "1h" })).json()) as { key: { id: string } };
    expect(await env.OAUTH_KV.get(`apikey:${key.id}`)).toBe(await deriveAccountRef(OWNER, PHONE_REF_SECRET));
  });

  it("api-mode.REVOKE.1, REVOKE.3 — revoking stops the key at once; another account cannot revoke it", async () => {
    const { createKey, request } = setup();
    const { secret, key } = (await (await createKey()).json()) as { secret: string; key: { id: string } };
    const other = await jwtFor("17373427172");
    expect((await request(`/ext/api-keys/${key.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${other}` } })).status).toBe(404);
    const owner = await jwtFor(OWNER);
    expect((await request(`/ext/api-keys/${key.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${owner}` } })).status).toBe(200);
    const call = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" });
    expect(call.status).toBe(401);
  });
});

describe("api-mode tool calls", () => {
  it("api-mode.CALL.1-2 — a valid key calls a served tool with JSON arguments (Bearer or X-API-Key)", async () => {
    const { createKey, request, execute } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify({ section: "community_changes" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, tool: "get_analytics", result: { hello: "world" } });
    expect(execute.mock.calls[0][3]).toBe("get_analytics");
    expect(execute.mock.calls[0][4]).toEqual({ section: "community_changes" });
    const viaHeader = await request("/api/v1/tools/list_communities", { method: "POST", headers: { "X-API-Key": secret } });
    expect(viaHeader.status).toBe(200);
  });

  it("api-mode.SECURITY.1 — a key in the URL is refused before anything else", async () => {
    const { createKey, request, execute } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    const res = await request(`/api/v1/tools/get_analytics?apiKey=${secret}`, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("key_in_url");
    expect(execute).not.toHaveBeenCalled();
  });

  it("api-mode.SECURITY.2 — tool-call answers carry no CORS headers (a web page cannot use a visitor's key)", async () => {
    const { createKey, request } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}`, Origin: "https://evil.example" }, body: "{}" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("api-mode.CALL.4, CALL.3 — missing, malformed and unknown keys all answer the same 401", async () => {
    const { request } = setup();
    for (const auth of [undefined, "Bearer nope", `Bearer kak_${"A".repeat(16)}_${"B".repeat(43)}`]) {
      const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers: auth ? { Authorization: auth } : {}, body: "{}" });
      expect(res.status).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe("invalid_key");
    }
  });

  it("api-mode.IP.3 — a bound key used from another address gets 403 and the tool never runs", async () => {
    const { createKey, request, execute } = setup();
    const { secret } = (await (await createKey({ name: "s", ips: ["198.51.100.0/24"] })).json()) as { secret: string };
    const res = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}", ip: "203.0.113.7" });
    expect(res.status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
    const ok = await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}", ip: "198.51.100.42" });
    expect(ok.status).toBe(200);
  });

  it("api-mode.CALL.6 — a tool API mode does not serve answers 404 (after the key is checked)", async () => {
    const { createKey, request, execute } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    expect((await request("/api/v1/tools/send_message", { method: "POST", body: "{}" })).status).toBe(401);
    const res = await request("/api/v1/tools/send_message", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" });
    expect(res.status).toBe(404);
    expect(execute).not.toHaveBeenCalled();
  });

  it("api-mode.CALL.5 — GET /api/v1/tools lists only the served tools", async () => {
    const { createKey, request } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    const res = await request("/api/v1/tools", { headers: { Authorization: `Bearer ${secret}` } });
    const { tools } = (await res.json()) as { tools: { name: string; readOnly: boolean }[] };
    expect(tools.map((t) => t.name).sort()).toEqual(["get_analytics", "list_communities"]);
    expect(tools.every((t) => t.readOnly)).toBe(true);
  });

  it("api-mode.CALL.1 — arguments must be a JSON object of at most 64 KB", async () => {
    const { createKey, request } = setup();
    const { secret } = (await (await createKey()).json()) as { secret: string };
    const auth = { Authorization: `Bearer ${secret}` };
    expect((await request("/api/v1/tools/get_analytics", { method: "POST", headers: auth, body: "[1]" })).status).toBe(400);
    expect((await request("/api/v1/tools/get_analytics", { method: "POST", headers: auth, body: "{" })).status).toBe(400);
    expect((await request("/api/v1/tools/get_analytics", { method: "POST", headers: auth, body: JSON.stringify({ q: "x".repeat(70_000) }) })).status).toBe(413);
  });

  it("api-mode.AUDIT.1, AUDIT.3 — each call is in the audit log the owner reads (no arguments)", async () => {
    const { createKey, request } = setup();
    const { secret, key } = (await (await createKey()).json()) as { secret: string; key: { id: string } };
    await request("/api/v1/tools/get_analytics", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify({ section: "secret-ish" }) });
    const res = await request(`/ext/api-keys/audit?key=${key.id}`, { headers: { Authorization: `Bearer ${await jwtFor(OWNER)}` } });
    const { calls } = (await res.json()) as { calls: Record<string, unknown>[] };
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ keyId: key.id, tool: "get_analytics", outcome: "ok", ip: "203.0.113.7" });
    expect(JSON.stringify(calls)).not.toContain("secret-ish");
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

  it("api-mode.CREDITS.1 — a call is relayed as the extension's call and recorded in the account's ledger on its key", async () => {
    const { env, recorded, roomCalls } = roadEnv();
    const answer = await executeApiTool(env, "acct_x", "KEYID0000000000A", "list_communities", { limit: 5 });
    expect(answer).toMatchObject({ status: 200, outcome: "ok", body: { ok: true, result: { rows: 1 } } });
    expect(roomCalls[0]).toMatchObject({ method: "manage_communities", params: { limit: 5, action: "list" } });
    const { cells, options } = recorded[0] as { cells: Record<string, unknown>[]; options: Record<string, unknown> };
    expect(cells[0]).toMatchObject({ path: "cloud", connection: "api-KEYID0000000000A", app: "API", tool: "manage_communities", outcome: "ok", calls: 1 });
    expect(options.reservation).toMatch(/^api:/);
  });

  it("api-mode.CREDITS.2 — past the plan's credits the call is refused (429) and never reaches WhatsApp", async () => {
    const { env, roomCalls, recorded } = roadEnv({ ledger: { refuse: true } });
    const answer = await executeApiTool(env, "acct_x", "KEYID0000000000A", "get_analytics", {});
    expect(answer).toMatchObject({ status: 429, outcome: "refused", body: { code: "credits_exhausted", detail: "Out of credits." } });
    expect(roomCalls).toEqual([]);
    expect((recorded[0] as { cells: { outcome: string }[] }).cells[0].outcome).toBe("refused");
  });

  it("api-mode.CALL.8 — WhatsApp not connected answers 503 whatsapp_offline and gives the reservation back", async () => {
    const { env, ledger } = roadEnv({ room: { error: "Extension not connected" } });
    const answer = await executeApiTool(env, "acct_x", "KEYID0000000000A", "get_analytics", {});
    expect(answer).toMatchObject({ status: 503, outcome: "offline", body: { code: "whatsapp_offline" } });
    expect(ledger.use).toHaveBeenCalledWith(expect.objectContaining({ change: "refund" }));
  });

  it("api-mode.CREDITS.4 — while the overage meter is on, API calls are refused rather than run unmetered", async () => {
    const { env, roomCalls } = roadEnv();
    (env as { MCP_OVERAGE_LEDGER?: string }).MCP_OVERAGE_LEDGER = "on";
    expect(await executeApiTool(env, "acct_x", "KEYID0000000000A", "get_analytics", {})).toMatchObject({ status: 503, body: { code: "metering_unavailable" } });
    expect(roomCalls).toEqual([]);
  });

  it("api-mode.CREDITS.1 — with the ledger switched off the call still runs (nothing recorded)", async () => {
    const { env, recorded } = roadEnv({ ledger: "off" });
    expect((await executeApiTool(env, "acct_x", "KEYID0000000000A", "get_analytics", {})).status).toBe(200);
    expect(recorded).toEqual([]);
  });
});
