import OAuthProvider, {
  getOAuthApi,
  type OAuthHelpers,
  type TokenExchangeCallbackOptions,
} from "@cloudflare/workers-oauth-provider";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isGoogleClient,
  FIXED_LIFETIME_SECONDS,
  IDLE_EXPIRED_DESCRIPTION,
  IDLE_LIMIT_SECONDS,
  activityKey,
  connectionLifetimeCallback,
  grantKey,
  grantRefFromToken,
  handleTokenRequest,
  withDefaultLifetime,
  type ConnectionView,
  type StoredGrant,
} from "./connection-lifetime";
import type { ConnectionLifetime } from "./connection-lifetime-options";
import { buildOAuthOptions, createFetchHandler } from "./index";
import { deriveAccountRef } from "./otp";
import { VerifyOTPSchema } from "./schemas";
import type { Env } from "./types";
import { FakeKV } from "./test-support/fake-kv";

vi.mock("./claude-directory-mcp", () => ({ ClaudeDirectoryMCP: { serve: () => ({ fetch: async () => new Response("directory") }) } }));
vi.mock("./relay-mcp", () => ({
  RelayMCP: {
    serveSSE: () => ({ fetch: async () => new Response("sse") }),
    serve: () => ({ fetch: async () => new Response("mcp") }),
  },
}));

vi.mock("./relay-room", () => ({
  RelayRoom: class RelayRoom {},
}));

vi.mock("./deployment-chain", () => ({
  DeploymentChainDO: class DeploymentChainDO {},
}));

const DAY = 24 * 3600;
const ORIGIN = "https://mcp.kaptionai.com";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const CODE_VERIFIER = "kaption-test-code-verifier-0123456789-abcdefghijklmnop";
const JWT_SECRET = "jwt-secret";
const PHONE_REF_SECRET = "phone-ref-secret";
const PHONE = "5491155551234";
const OTHER_PHONE = "5491155559876";
const NEXT = { fetch: async () => new Response("next") };

interface Target {
  call(path: string, init?: RequestInit): Promise<Response>;
  helpers: OAuthHelpers;
}

function createContext() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(pending.splice(0)) };
}

/** The relay as deployed: createFetchHandler over the real OAuth library. */
function createRelay() {
  const kv = new FakeKV();
  const env = {
    OAUTH_KV: kv,
    JWT_SECRET,
    PHONE_REF_SECRET,
    INTERNAL_API_KEY: "internal-api-key",
    EPHEMERAL_STATE_SECRET: "ephemeral-state-secret",
  } as unknown as Env;
  const handler = createFetchHandler(NEXT);
  const { ctx, settle } = createContext();
  // One env object for every call, as in a Worker isolate.
  const callAt = async (origin: string, path: string, init?: RequestInit) => {
    const response = await handler(new Request(`${origin}${path}`, init), env, ctx);
    await settle();
    return response;
  };
  const relay: Target & { kv: FakeKV; env: Env; callAt: typeof callAt } = {
    kv,
    env,
    callAt,
    helpers: getOAuthApi(buildOAuthOptions(ORIGIN, NEXT), env),
    call: (path, init) => callAt(ORIGIN, path, init),
  };
  return relay;
}

/** The relay before connection lifetimes: the same provider on the library's defaults. */
function legacyRelay(env: Env): Target {
  const { refreshTokenTTL, clientRegistrationTTL, tokenExchangeCallback, ...options } = buildOAuthOptions(
    ORIGIN,
    NEXT,
  );
  const provider = new OAuthProvider(options);
  const { ctx, settle } = createContext();
  return {
    helpers: getOAuthApi(options, env),
    async call(path, init) {
      const response = await provider.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
      await settle();
      return response;
    },
  };
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

async function register(target: Target, clientName = "Claude", redirectUri = REDIRECT_URI): Promise<string> {
  const response = await target.call("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface Tokens {
  access_token: string;
  refresh_token: string;
}

/** The consent (completed as the verify-otp route does) and the app's code exchange. */
async function connect(
  target: Target,
  {
    clientId,
    userId,
    lifetime,
    redirectUri = REDIRECT_URI,
    extraMetadata = {},
  }: { clientId: string; userId: string; lifetime?: ConnectionLifetime; redirectUri?: string; extraMetadata?: Record<string, unknown> },
): Promise<Tokens> {
  const authorize = new URL(`${ORIGIN}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "kaption:access",
    state: "state",
    code_challenge: await pkceChallenge(CODE_VERIFIER),
    code_challenge_method: "S256",
  }).toString();
  const request = await target.helpers.parseAuthRequest(new Request(authorize));
  const { redirectTo } = await target.helpers.completeAuthorization({
    request,
    userId,
    scope: request.scope,
    // A connection from before lifetimes carries neither field.
    metadata: { ...(lifetime ? { label: "WhatsApp", lifetime } : { label: "WhatsApp" }), ...extraMetadata },
    props: lifetime ? { accountRef: userId, connectionLifetime: lifetime } : { accountRef: userId },
  });
  const code = new URL(redirectTo).searchParams.get("code") ?? "";
  const response = await target.call(
    "/token",
    form({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: CODE_VERIFIER,
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Tokens;
}

const refresh = (target: Target, clientId: string, refreshToken: string) =>
  target.call("/token", form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }));

async function refreshOk(target: Target, clientId: string, refreshToken: string): Promise<Tokens> {
  const response = await refresh(target, clientId, refreshToken);
  expect(response.status).toBe(200);
  return (await response.json()) as Tokens;
}

const grantOf = (token: string) => grantKey(grantRefFromToken(token)!);

const nowSeconds = () => Math.floor(Date.now() / 1000);

const advanceDays = (days: number) => vi.setSystemTime(Date.now() + days * DAY * 1000);

function kaptionJwt(phone: string): Promise<string> {
  return new SignJWT({ phoneNumber: phone })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("30d")
    .sign(new TextEncoder().encode(JWT_SECRET));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-11T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("connection lifetimes on the real OAuth provider (mcp.CLOUD_RELAY.9/10)", () => {
  it("keeps a 'While I use it' connection going past 30 days, for as long as it is used", async () => {
    const relay = createRelay();
    const clientId = await register(relay);
    let tokens = await connect(relay, { clientId, userId: "account-1", lifetime: "inactive-90d" });

    expect(relay.kv.json(grantOf(tokens.refresh_token))?.expiresAt).toBeUndefined();
    expect(relay.kv.expirationOf(grantOf(tokens.refresh_token))).toBeUndefined();

    for (let use = 0; use < 4; use++) {
      advanceDays(89);
      tokens = await refreshOk(relay, clientId, tokens.refresh_token);
    }
  });

  it("ends a 'While I use it' connection after 90 days without use, and revokes it", async () => {
    const relay = createRelay();
    const clientId = await register(relay);
    const tokens = await connect(relay, { clientId, userId: "account-1", lifetime: "inactive-90d" });

    advanceDays(91);
    const response = await refresh(relay, clientId, tokens.refresh_token);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_grant", error_description: IDLE_EXPIRED_DESCRIPTION });
    expect(relay.kv.json(grantOf(tokens.refresh_token))).toBeNull();
    expect(relay.kv.json(activityKey(grantRefFromToken(tokens.refresh_token)!))).toBeNull();
  });

  it("gives a 'For 1 year' connection one year, used or not", async () => {
    const relay = createRelay();
    const clientId = await register(relay);
    const connectedAt = nowSeconds();
    let tokens = await connect(relay, { clientId, userId: "account-1", lifetime: "fixed-1y" });

    expect(relay.kv.json(grantOf(tokens.refresh_token))?.expiresAt).toBe(connectedAt + FIXED_LIFETIME_SECONDS);

    advanceDays(200); // idle far longer than 90 days
    tokens = await refreshOk(relay, clientId, tokens.refresh_token);
    advanceDays(166); // day 366
    expect((await refresh(relay, clientId, tokens.refresh_token)).status).toBe(400);
  });

  it("keeps an 'Until I disconnect it' connection with no end", async () => {
    const relay = createRelay();
    const clientId = await register(relay);
    const tokens = await connect(relay, { clientId, userId: "account-1", lifetime: "until-revoked" });

    advanceDays(400);
    await refreshOk(relay, clientId, tokens.refresh_token);
  });

  it("no longer lets app registrations expire", async () => {
    const relay = createRelay();
    const clientId = await register(relay);

    expect(relay.kv.json(`client:${clientId}`)).not.toBeNull();
    expect(relay.kv.expirationOf(`client:${clientId}`)).toBeUndefined();
  });
});

describe("connections made before lifetimes (mcp.CLOUD_RELAY.11)", () => {
  it("move to 'While I use it' on their next refresh and outlive the old 30-day end", async () => {
    const relay = createRelay();
    const legacy = legacyRelay(relay.env);
    const clientId = await register(legacy);
    const connectedAt = nowSeconds();
    let tokens = await connect(legacy, { clientId, userId: "account-1" });

    expect(relay.kv.json(grantOf(tokens.refresh_token))?.expiresAt).toBe(connectedAt + 30 * DAY);
    expect(relay.kv.expirationOf(`client:${clientId}`)).toBe(connectedAt + 90 * DAY);

    advanceDays(20);
    const movedAt = nowSeconds();
    tokens = await refreshOk(relay, clientId, tokens.refresh_token);

    const moved = relay.kv.json(grantOf(tokens.refresh_token));
    expect(moved?.expiresAt).toBeUndefined();
    expect(moved?.metadata).toEqual({ label: "WhatsApp", lifetime: "inactive-90d", lifetimeSince: movedAt });
    expect(relay.kv.expirationOf(grantOf(tokens.refresh_token))).toBeUndefined();
    expect(relay.kv.expirationOf(`client:${clientId}`)).toBeUndefined();

    advanceDays(25); // day 45 — the old refresh token would be dead by now
    tokens = await refreshOk(relay, clientId, tokens.refresh_token);
    advanceDays(91);
    expect((await refresh(relay, clientId, tokens.refresh_token)).status).toBe(400);
  });

  it("are left alone when the caller does not hold the connection's refresh token", async () => {
    const relay = createRelay();
    const legacy = legacyRelay(relay.env);
    const clientId = await register(legacy);
    const tokens = await connect(legacy, { clientId, userId: "account-1" });
    const { userId, grantId } = grantRefFromToken(tokens.refresh_token)!;

    const response = await refresh(relay, clientId, `${userId}:${grantId}:not-the-secret`);

    expect(response.status).toBe(400);
    const untouched = relay.kv.json(grantOf(tokens.refresh_token));
    expect(untouched?.expiresAt).toBeDefined();
    expect(untouched?.metadata).toEqual({ label: "WhatsApp" });
  });
});

describe("Connected apps — /ext/connections (mcp.CLOUD_RELAY.12)", () => {
  it("lists the account's own connections and disconnects one", async () => {
    const relay = createRelay();
    const account = (await deriveAccountRef(PHONE, PHONE_REF_SECRET))!;
    const someoneElse = (await deriveAccountRef(OTHER_PHONE, PHONE_REF_SECRET))!;
    const claude = await register(relay, "Claude");
    const chatgpt = await register(relay, "ChatGPT");

    const claudeConnectedAt = nowSeconds();
    const claudeTokens = await connect(relay, { clientId: claude, userId: account, lifetime: "inactive-90d" });
    advanceDays(1);
    const chatgptConnectedAt = nowSeconds();
    await connect(relay, { clientId: chatgpt, userId: account, lifetime: "fixed-1y" });
    await connect(relay, { clientId: claude, userId: someoneElse, lifetime: "until-revoked" });

    const headers = { Authorization: `Bearer ${await kaptionJwt(PHONE)}` };
    const listed = await relay.call("/ext/connections", { headers });
    expect(listed.status).toBe(200);
    expect(listed.headers.get("access-control-allow-origin")).toBe("*");
    const { connections } = (await listed.json()) as { connections: ConnectionView[] };
    expect(connections).toEqual([
      expect.objectContaining({
        appName: "ChatGPT",
        lifetime: "fixed-1y",
        connectedAt: chatgptConnectedAt * 1000,
        lastUsedAt: chatgptConnectedAt * 1000,
        endsAt: (chatgptConnectedAt + FIXED_LIFETIME_SECONDS) * 1000,
      }),
      expect.objectContaining({
        appName: "Claude",
        lifetime: "inactive-90d",
        connectedAt: claudeConnectedAt * 1000,
        lastUsedAt: claudeConnectedAt * 1000,
        endsAt: (claudeConnectedAt + IDLE_LIMIT_SECONDS) * 1000,
      }),
    ]);

    const removed = await relay.call(`/ext/connections/${connections[1].id}`, { method: "DELETE", headers });
    expect(removed.status).toBe(200);
    expect((await refresh(relay, claude, claudeTokens.refresh_token)).status).toBe(400);
    const after = (await (await relay.call("/ext/connections", { headers })).json()) as {
      connections: ConnectionView[];
    };
    expect(after.connections.map((connection) => connection.appName)).toEqual(["ChatGPT"]);
  });

  it("never reaches another account's connections", async () => {
    const relay = createRelay();
    const someoneElse = (await deriveAccountRef(OTHER_PHONE, PHONE_REF_SECRET))!;
    const claude = await register(relay);
    const theirTokens = await connect(relay, { clientId: claude, userId: someoneElse, lifetime: "inactive-90d" });
    const { grantId } = grantRefFromToken(theirTokens.refresh_token)!;
    const headers = { Authorization: `Bearer ${await kaptionJwt(PHONE)}` };

    const listed = (await (await relay.call("/ext/connections", { headers })).json()) as {
      connections: ConnectionView[];
    };
    expect(listed.connections).toEqual([]);
    expect((await relay.call(`/ext/connections/${grantId}`, { method: "DELETE", headers })).status).toBe(200);
    await refreshOk(relay, claude, theirTokens.refresh_token);
  });

  it("requires the extension's Kaption session", async () => {
    const relay = createRelay();

    expect((await relay.call("/ext/connections")).status).toBe(401);
    expect((await relay.call("/ext/connections", { headers: { Authorization: "Bearer not-a-jwt" } })).status).toBe(401);
    expect((await relay.call("/ext/connections/some-id", { method: "DELETE" })).status).toBe(401);
    const preflight = await relay.call("/ext/connections/some-id", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("DELETE");
  });
});

describe("mcp-connection-permissions.RELAY.6 the level stored with a connection", () => {
  it("mcp-connection-permissions.RELAY.6, UI_CONNECTIONS.1 — the list shows each connection's stored level; PUT changes it and the clear drops every one", async () => {
    const relay = createRelay();
    const account = (await deriveAccountRef(PHONE, PHONE_REF_SECRET))!;
    const claude = await register(relay, "Claude");
    const chatgpt = await register(relay, "ChatGPT");
    await connect(relay, { clientId: claude, userId: account, lifetime: "inactive-90d", extraMetadata: { permissions: { level: "organize", masking: true } } });
    advanceDays(1);
    await connect(relay, { clientId: chatgpt, userId: account, lifetime: "inactive-90d" });
    const headers = { Authorization: `Bearer ${await kaptionJwt(PHONE)}`, "Content-Type": "application/json" };
    const list = async () => ((await (await relay.call("/ext/connections", { headers })).json()) as { connections: Array<ConnectionView & { permissions: unknown }> }).connections;

    let connections = await list();
    expect(connections.map((c) => [c.appName, c.permissions])).toEqual([["ChatGPT", null], ["Claude", { level: "organize", masking: true }]]);
    const claudeId = connections[1].id;

    const put = await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "full", masking: false }) });
    expect(put.status).toBe(200);
    expect(put.headers.get("access-control-allow-origin")).toBe("*");
    connections = await list();
    expect(connections[1].permissions).toEqual({ level: "full", masking: false });

    expect((await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "admin" }) })).status).toBe(400);
    expect((await relay.call(`/ext/connections/not-mine/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "read" }) })).status).toBe(404);

    const cleared = await relay.call("/ext/connections/permissions/clear", { method: "POST", headers });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { cleared: number }).cleared).toBe(2);
    connections = await list();
    expect(connections.map((c) => c.permissions)).toEqual([null, null]);

    // { clear: true } on one connection, then a new level again.
    await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "read", masking: true }) });
    expect((await list())[1].permissions).toEqual({ level: "read", masking: true });
    await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ clear: true }) });
    expect((await list())[1].permissions).toBeNull();
  });

  it("mcp-connection-permissions.V2.4-2 — PUT without masking stores it on with v2 off (unchanged) and off when the extension reports permissions_v2", async () => {
    const relay = createRelay();
    const account = (await deriveAccountRef(PHONE, PHONE_REF_SECRET))!;
    const claude = await register(relay, "Claude");
    await connect(relay, { clientId: claude, userId: account, lifetime: "inactive-90d" });
    const headers = { Authorization: `Bearer ${await kaptionJwt(PHONE)}`, "Content-Type": "application/json" };
    const list = async () => ((await (await relay.call("/ext/connections", { headers })).json()) as { connections: Array<ConnectionView & { permissions: unknown }> }).connections;
    const claudeId = (await list())[0].id;
    const setFeatures = (features: unknown) => {
      (relay.env as any).RELAY_ROOM = { idFromName: (n: string) => n, get: () => ({ manageFeatures: async () => features }) };
    };

    setFeatures({ connection_permissions: true });
    await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "read" }) });
    expect((await list())[0].permissions).toEqual({ level: "read", masking: true });

    setFeatures({ connection_permissions: true, permissions_v2: true });
    const put = await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "read" }) });
    expect(((await put.json()) as { permissions: unknown }).permissions).toEqual({ level: "read", masking: false });
    expect((await list())[0].permissions).toEqual({ level: "read", masking: false });
    // An explicit masking is kept as sent.
    await relay.call(`/ext/connections/${claudeId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "full", masking: true }) });
    expect((await list())[0].permissions).toEqual({ level: "full", masking: true });
  });

  it("mcp-connection-permissions.RELAY.6 — never another account's connection, and only with the extension's Kaption session", async () => {
    const relay = createRelay();
    const someoneElse = (await deriveAccountRef(OTHER_PHONE, PHONE_REF_SECRET))!;
    const claude = await register(relay);
    const theirs = await connect(relay, { clientId: claude, userId: someoneElse, lifetime: "inactive-90d" });
    const { grantId } = grantRefFromToken(theirs.refresh_token)!;
    const headers = { Authorization: `Bearer ${await kaptionJwt(PHONE)}`, "Content-Type": "application/json" };
    expect((await relay.call(`/ext/connections/${grantId}/permissions`, { method: "PUT", headers, body: JSON.stringify({ level: "read" }) })).status).toBe(404);
    expect((await relay.call(`/ext/connections/${grantId}/permissions`, { method: "PUT", body: JSON.stringify({ level: "read" }) })).status).toBe(401);
    expect((await relay.call("/ext/connections/permissions/clear", { method: "POST" })).status).toBe(401);
    const preflight = await relay.call(`/ext/connections/${grantId}/permissions`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PUT");
  });
});

describe("signing in on either hostname", () => {
  it("accepts each hostname's own resource, whichever hostname the isolate served first", async () => {
    const relay = createRelay();
    const clientId = await register(relay);
    const challenge = await pkceChallenge(CODE_VERIFIER);
    const authorize = (origin: string) =>
      relay.callAt(
        origin,
        `/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          scope: "kaption:access",
          state: "state",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: `${origin}/mcp`, // RFC 8707 — Claude and ChatGPT send it
        })}`,
      );

    for (const origin of ["https://mcp-ext.kaptionai.com", "https://mcp.kaptionai.com", "https://mcp-ext.kaptionai.com"]) {
      const response = await authorize(origin);
      expect({ origin, body: await response.text() }).toEqual({ origin, body: "next" }); // reached the sign-in page
    }
  });
});

describe("connectionLifetimeCallback", () => {
  const exchange = (grantType: string, connectionLifetime?: string) =>
    connectionLifetimeCallback({ grantType, props: { connectionLifetime } } as unknown as TokenExchangeCallbackOptions);

  it("gives only a one-year connection a library lifetime, at its first token exchange", () => {
    expect(exchange("authorization_code", "fixed-1y")).toEqual({ refreshTokenTTL: FIXED_LIFETIME_SECONDS });
    expect(exchange("authorization_code", "inactive-90d")).toBeUndefined();
    expect(exchange("authorization_code", "until-revoked")).toBeUndefined();
    expect(exchange("authorization_code")).toBeUndefined();
  });

  it("never sets a lifetime during a refresh, which the library would reject", () => {
    expect(exchange("refresh_token", "fixed-1y")).toBeUndefined();
  });
});

describe("handleTokenRequest", () => {
  it("still lets the provider answer when the lifetime check itself fails", async () => {
    const kv = {
      get: vi.fn(async () => {
        throw new Error("KV unavailable");
      }),
      put: vi.fn(async () => undefined),
    } as unknown as KVNamespace;
    const forward = vi.fn(async () => Response.json({ access_token: "a", refresh_token: "u:g:next" }));
    const { ctx, settle } = createContext();

    const response = await handleTokenRequest(
      new Request(`${ORIGIN}/token`, form({ grant_type: "refresh_token", refresh_token: "u:g:secret" })),
      { OAUTH_KV: kv },
      ctx,
      forward,
      () => {
        throw new Error("not needed");
      },
    );
    await settle();

    expect(response.status).toBe(200);
    expect(forward).toHaveBeenCalledOnce();
  });

  it("passes other grants and non-form bodies straight to the provider", async () => {
    const forward = vi.fn(async () => new Response("from provider"));
    const { ctx } = createContext();

    for (const init of [
      form({ grant_type: "client_credentials" }),
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ]) {
      const response = await handleTokenRequest(
        new Request(`${ORIGIN}/token`, init),
        { OAUTH_KV: new FakeKV() as unknown as KVNamespace },
        ctx,
        forward,
        () => {
          throw new Error("not needed");
        },
      );
      expect(await response.text()).toBe("from provider");
    }
    expect(forward).toHaveBeenCalledTimes(2);
  });
});

describe("withDefaultLifetime", () => {
  it("drops the old deadline and keeps the rest of the record", () => {
    const legacy = {
      id: "grant",
      clientId: "client",
      createdAt: 100,
      expiresAt: 100 + 30 * DAY,
      metadata: { label: "WhatsApp" },
      refreshTokenId: "hash",
    } as StoredGrant;

    expect(withDefaultLifetime(legacy, 500)).toEqual({
      id: "grant",
      clientId: "client",
      createdAt: 100,
      metadata: { label: "WhatsApp", lifetime: "inactive-90d", lifetimeSince: 500 },
      refreshTokenId: "hash",
    });
  });
});

describe("the consent form", () => {
  it("accepts one of the three lifetimes, or none, and nothing else", () => {
    const base = { verifyTicket: "ticket", code: "123456" };
    for (const connectionLifetime of ["inactive-90d", "fixed-1y", "until-revoked", undefined]) {
      expect(VerifyOTPSchema.safeParse({ ...base, connectionLifetime }).success).toBe(true);
    }
    expect(VerifyOTPSchema.safeParse({ ...base, connectionLifetime: "forever" }).success).toBe(false);
  });
});

// mcp.CLOUD_RELAY.22 — Google asks MCP servers not to rotate refresh tokens.
describe("refresh tokens for Google's apps", () => {
  const GOOGLE_REDIRECT = "https://oauth-redirect.googleusercontent.com/r/kaption-connector";

  it("returns the same refresh token on every refresh, and it keeps working", async () => {
    const relay = createRelay();
    const clientId = await register(relay, "Gemini", GOOGLE_REDIRECT);
    const first = await connect(relay, { clientId, userId: "account-1", lifetime: "inactive-90d", redirectUri: GOOGLE_REDIRECT });

    for (let use = 0; use < 5; use++) {
      advanceDays(89); // past the old 30-day end and close to the idle limit each time
      const tokens = await refreshOk(relay, clientId, first.refresh_token);
      expect(tokens.refresh_token).toBe(first.refresh_token);
      expect(tokens.access_token).not.toBe(first.access_token);
      const unwrapped = await relay.helpers.unwrapToken(tokens.access_token);
      expect(unwrapped?.grant.props).toMatchObject({ accountRef: "account-1" });
    }
    const grant = relay.kv.json(grantOf(first.refresh_token)) as StoredGrant;
    expect(grant.previousRefreshTokenId).toBeUndefined();
  });

  it("still ends after 90 days without use, as the person chose", async () => {
    const relay = createRelay();
    const clientId = await register(relay, "Gemini", GOOGLE_REDIRECT);
    const tokens = await connect(relay, { clientId, userId: "account-1", lifetime: "inactive-90d", redirectUri: GOOGLE_REDIRECT });
    await refreshOk(relay, clientId, tokens.refresh_token);
    advanceDays(91);
    expect((await refresh(relay, clientId, tokens.refresh_token)).status).toBe(400);
  });

  it("keeps a one-year connection's end date", async () => {
    const relay = createRelay();
    const clientId = await register(relay, "Gemini", GOOGLE_REDIRECT);
    const connectedAt = nowSeconds();
    const tokens = await connect(relay, { clientId, userId: "account-1", lifetime: "fixed-1y", redirectUri: GOOGLE_REDIRECT });
    advanceDays(100);
    expect((await refreshOk(relay, clientId, tokens.refresh_token)).refresh_token).toBe(tokens.refresh_token);
    expect(relay.kv.json(grantOf(tokens.refresh_token))?.expiresAt).toBe(connectedAt + FIXED_LIFETIME_SECONDS);
    advanceDays(266);
    expect((await refresh(relay, clientId, tokens.refresh_token)).status).toBe(400);
  });

  it("keeps rotating for every other app", async () => {
    const relay = createRelay();
    const clientId = await register(relay);
    const first = await connect(relay, { clientId, userId: "account-1", lifetime: "inactive-90d" });
    const second = await refreshOk(relay, clientId, first.refresh_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const third = await refreshOk(relay, clientId, second.refresh_token);
    expect(third.refresh_token).not.toBe(second.refresh_token);
    // The token two rotations back no longer works.
    expect((await refresh(relay, clientId, first.refresh_token)).status).toBe(400);
  });

  it("recognizes only clients whose every redirect is one of Google's OAuth hosts", () => {
    expect(isGoogleClient({ redirectUris: [GOOGLE_REDIRECT] })).toBe(true);
    expect(isGoogleClient({ redirectUris: ["https://oauth-redirect-sandbox.googleusercontent.com/r/x"] })).toBe(true);
    expect(isGoogleClient({ redirectUris: [GOOGLE_REDIRECT, REDIRECT_URI] })).toBe(false);
    expect(isGoogleClient({ redirectUris: ["https://evil.googleusercontent.com/r/x"] })).toBe(false);
    expect(isGoogleClient({ redirectUris: [] })).toBe(false);
    expect(isGoogleClient(null)).toBe(false);
  });
});

describe("why a refresh was refused (refresh-failures)", () => {
  const lines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([tag]) => tag === "[refresh-failed]").map(([, json]) => JSON.parse(String(json)) as Record<string, unknown>);
  const USER = "phone-ref-account-of-the-test";
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  async function connected(name = "ChatGPT") {
    const relay = createRelay();
    const clientId = await register(relay, name);
    const tokens = await connect(relay, { clientId, userId: USER, lifetime: "inactive-90d" });
    return { relay, clientId, tokens };
  }

  it("LOG.1 leaves no line when a refresh works", async () => {
    const { relay, clientId, tokens } = await connected();
    await refreshOk(relay, clientId, tokens.refresh_token);
    expect(lines(warn)).toEqual([]);
  });

  it("REASON.2 tells a replaced connection from one that is simply gone", async () => {
    const { relay, clientId, tokens } = await connected();
    const newer = await connect(relay, { clientId, userId: USER, lifetime: "inactive-90d" });
    await relay.kv.delete(grantOf(tokens.refresh_token));
    expect((await refresh(relay, clientId, tokens.refresh_token)).status).toBe(400);
    await relay.kv.delete(grantOf(newer.refresh_token));
    expect((await refresh(relay, clientId, newer.refresh_token)).status).toBe(400);
    expect(lines(warn)).toEqual([
      { reason: "connection-replaced", app: "ChatGPT", status: 400 },
      { reason: "connection-gone", app: "ChatGPT", status: 400 },
    ]);
  });

  it("REASON.1 names stale, malformed, missing, wrong-app and unknown-app refreshes", async () => {
    const { relay, clientId, tokens } = await connected();
    const other = await register(relay, "Claude");
    const ref = grantRefFromToken(tokens.refresh_token)!;
    await refresh(relay, clientId, `${ref.userId}:${ref.grantId}:wrong-secret`);
    await refresh(relay, clientId, "not-a-token");
    await refresh(relay, clientId, "");
    await refresh(relay, other, tokens.refresh_token);
    await refresh(relay, "nobody", tokens.refresh_token);
    expect(lines(warn).map((line) => [line.reason, line.app])).toEqual([
      ["stale-token", "ChatGPT"],
      ["malformed-token", "ChatGPT"],
      ["missing-token", "ChatGPT"],
      ["other-client", "Claude"],
      ["unknown-client", "unknown"],
    ]);
  });

  it("REASON.3 names an idle connection", async () => {
    const { relay, clientId, tokens } = await connected();
    advanceDays(91);
    const response = await refresh(relay, clientId, tokens.refresh_token);
    expect(await response.json()).toEqual({ error: "invalid_grant", error_description: IDLE_EXPIRED_DESCRIPTION });
    expect(lines(warn)).toEqual([{ reason: "idle-expired", app: "ChatGPT", status: 400 }]);
  });

  it("LOG.2 writes only the fixed words, whatever the request holds", async () => {
    const relay = createRelay();
    const clientId = await register(relay, `ChatGPT ${PHONE}`);
    const secret = "very-secret-value";
    await refresh(relay, clientId, `${PHONE}:grant-id:${secret}`);
    const written = JSON.stringify(warn.mock.calls);
    for (const hidden of [PHONE, secret, "grant-id", clientId]) expect(written).not.toContain(hidden);
    expect(Object.keys(lines(warn)[0]).sort()).toEqual(["app", "reason", "status"]);
  });

  it("LOG.3 keeps the provider's answer, and its error, when storage fails", async () => {
    const broken = async () => {
      throw new Error("KV unavailable");
    };
    const env = { OAUTH_KV: { get: broken, list: broken, put: broken } as unknown as KVNamespace };
    const call = (forward: () => Promise<Response>) => {
      const { ctx, settle } = createContext();
      const request = new Request(`${ORIGIN}/token`, form({ grant_type: "refresh_token", refresh_token: "u:g:s", client_id: "c" }));
      return handleTokenRequest(request, env, ctx, forward, () => {
        throw new Error("not needed");
      }).finally(settle);
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refusal = { error: "invalid_grant", error_description: "Grant not found" };
    const response = await call(async () => Response.json(refusal, { status: 400 }));
    expect([response.status, await response.json()]).toEqual([400, refusal]);
    await expect(call(async () => Promise.reject(new Error("provider broke")))).rejects.toThrow("provider broke");
    quiet.mockRestore();
    expect(lines(warn)).toEqual([
      { reason: "connection-gone", app: "unknown", status: 400 },
      { reason: "exception", app: "unknown", status: 500 },
    ]);
  });
});
