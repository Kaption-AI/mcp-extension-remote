/**
 * mcp-connect-flow.SETUP_* — connect from the website with a setup ID, driven through createFetchHandler over the REAL
 * OAuth library (FakeKV): making IDs, the sign-in page's attempt, the claim with a proven phone, expiry, single use, a
 * second number refused, the finished sign-in and the token's routing on the ?setup= address. Fictional 555 numbers.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";

const state = vi.hoisted(() => ({ env: {} as any, cookies: new Map<string, string>(), logs: [] as string[], pending: [] as Promise<unknown>[] }));

vi.mock("./claude-directory-mcp", () => ({ ClaudeDirectoryMCP: { serve: () => ({ fetch: async () => new Response("directory") }) } }));
vi.mock("./relay-mcp", () => ({
  RelayMCP: {
    serveSSE: () => ({ fetch: async () => new Response("sse") }),
    serve: () => ({ fetch: async () => new Response("mcp-tools") }),
  },
}));
vi.mock("./relay-room", () => ({ RelayRoom: class RelayRoom {} }));
vi.mock("./deployment-chain", () => ({ DeploymentChainDO: class DeploymentChainDO {} }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: state.env, ctx: { waitUntil: (p: Promise<unknown>) => void state.pending.push(p) } }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (state.cookies.has(name) ? { name, value: state.cookies.get(name)! } : undefined),
    delete: (name: string) => void state.cookies.delete(name),
    set: (name: string, value: string) => void state.cookies.set(name, value),
  }),
}));

import { createFetchHandler } from "./index";
import { deriveAccountRef, sealState } from "./otp";
import { FakeKV } from "./test-support/fake-kv";
import type { Env } from "./types";
import {
  SETUP_EVENT_POLICY,
  SETUP_ID_LENGTH,
  SETUP_MINT_POLICY,
  mintSetupId,
  readSetupId,
  setupKpiLine,
  setupSignInOn,
} from "./setup-id";
import { SETUP_COOKIE } from "./setup-signin";
import { claimLink } from "./setup-id-links";
import { POST as startPost } from "@/app/authorize/setup/start/route";
import { POST as pollPost } from "@/app/authorize/setup/poll/route";
import { POST as eventPost } from "@/app/authorize/setup/event/route";

const ORIGIN = "https://mcp.kaptionai.com";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const SECRET = "ephemeral-state-secret";
const JWT_SECRET = "jwt-secret";
const PHONE = "15555550123";
const OTHER = "15555550199";
const VERIFIER = "kaption-test-code-verifier-0123456789-abcdefghijklmnop";

beforeEach(() => {
  state.cookies.clear();
  state.logs = [];
  state.pending = [];
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void state.logs.push(String(line)));
});

function createRelay(extra: Partial<Env> = {}) {
  const kv = new FakeKV();
  const env = {
    OAUTH_KV: kv,
    JWT_SECRET,
    PHONE_REF_SECRET: "phone-ref-secret",
    INTERNAL_API_KEY: "internal-api-key",
    INTERNAL_API_BASE_URL: "https://api.test",
    EPHEMERAL_STATE_SECRET: SECRET,
    ...extra,
  } as unknown as Env;
  const pages: string[] = [];
  const routes: Record<string, (request: Request) => Promise<Response>> = {
    "/authorize/setup/start": startPost,
    "/authorize/setup/poll": pollPost,
    "/authorize/setup/event": eventPost,
  };
  const handler = createFetchHandler({
    async fetch(request: Request, oauthEnv: Env) {
      state.env = oauthEnv;
      const url = new URL(request.url);
      if (request.method === "POST" && routes[url.pathname]) return routes[url.pathname](request);
      pages.push(request.url);
      return new Response("<html>sign in</html>", { headers: { "Content-Type": "text/html" } });
    },
  } as any);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext;
  const call = async (path: string, init?: RequestInit, ip = "198.51.100.7") => {
    const headers = new Headers(init?.headers);
    headers.set("cf-connecting-ip", ip);
    const response = await handler(new Request(path.startsWith("http") ? path : `${ORIGIN}${path}`, { ...init, headers }), env, ctx);
    await Promise.all([...pending.splice(0), ...state.pending.splice(0)]);
    return response;
  };
  return { kv, env, call, pages };
}
type Relay = ReturnType<typeof createRelay>;

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function kaptionJwt(phone: string): Promise<string> {
  return new SignJWT({ phoneNumber: phone }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("30d").sign(new TextEncoder().encode(JWT_SECRET));
}

/** A Kaption connect code for this phone, as the relay mints it after the WhatsApp handshake (CONNECT_CODE.2). */
async function connectCode(relay: Relay, phone: string, code: string): Promise<string> {
  await relay.kv.put(`connect-code:${code}`, await sealState({ phone }, 600, SECRET), { expirationTtl: 600 });
  return code;
}

async function challenge(): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Claude: dynamic registration. */
async function registerClaude(relay: Relay): Promise<string> {
  const response = await relay.call("/register", json({ client_name: "Claude", redirect_uris: [CLAUDE_REDIRECT], token_endpoint_auth_method: "none" }));
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** A setup ID from the website's link (SETUP_ID.1). */
async function websiteId(relay: Relay, preview = false): Promise<string> {
  const response = await relay.call(`/setup/claude${preview ? "?preview=1" : ""}`);
  expect(response.status).toBe(302);
  const claude = new URL(response.headers.get("Location")!);
  const address = new URL(claude.searchParams.get("connectorUrl")!);
  return address.searchParams.get("setup")!;
}

/** Claude presses Connect: /authorize names the connector address as `resource`; the sign-in page gets its data. */
async function openSignIn(relay: Relay, clientId: string, setupId: string | null, extraQuery = ""): Promise<URL> {
  const resource = setupId ? `${ORIGIN}/mcp?setup=${setupId}${extraQuery}` : `${ORIGIN}/mcp`;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_REDIRECT,
    state: "st-1",
    code_challenge: await challenge(),
    code_challenge_method: "S256",
    resource,
  });
  const response = await relay.call(`/authorize?${params}`, { headers: { accept: "text/html" } });
  expect(response.status).toBe(200);
  return new URL(relay.pages.at(-1)!);
}

async function startPage(relay: Relay, page: URL) {
  // As SetupSignIn.tsx: the click id the relay put on the page (_ref) and the page's language go along (SETUP_KPI.5).
  const response = await relay.call("/authorize/setup/start", json({
    setup: page.searchParams.get("_setup"),
    oauthReqInfo: page.searchParams.get("_oauthReqInfo"),
    ref: page.searchParams.get("_ref"),
    lang: page.searchParams.get("lang"),
  }));
  return { response, body: (await response.json()) as Record<string, any> };
}

async function poll(relay: Relay, page: URL, attempt: string) {
  const response = await relay.call("/authorize/setup/poll", json({ attempt, oauthReqInfo: page.searchParams.get("_oauthReqInfo") }));
  return { response, body: (await response.json()) as Record<string, any> };
}

async function claim(relay: Relay, phone: string, body: Record<string, unknown>, jwtPhone = phone) {
  const response = await relay.call("/ext/setup/claim", json(body, { Authorization: `Bearer ${await kaptionJwt(jwtPhone)}` }));
  return { response, body: (await response.json()) as Record<string, any> };
}

async function tokenFor(relay: Relay, redirectTo: string, clientId: string) {
  const code = new URL(redirectTo).searchParams.get("code")!;
  const response = await relay.call("/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_REDIRECT, client_id: clientId, code_verifier: VERIFIER }).toString(),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

/** The whole website path, up to an approved and finished sign-in for `phone`. */
async function connectThroughSetup(relay: Relay, setupId: string, phone: string, code: string, extraQuery = "") {
  const clientId = await registerClaude(relay);
  const page = await openSignIn(relay, clientId, setupId, extraQuery);
  const started = await startPage(relay, page);
  expect(started.response.status).toBe(200);
  const claimed = await claim(relay, phone, { attempt: started.body.attempt, connectCode: await connectCode(relay, phone, code), via: "desktop" });
  const done = await poll(relay, page, started.body.attempt);
  return { clientId, page, started, claimed, done };
}

describe("mcp-connect-flow.SETUP_ID making IDs", () => {
  it("mcp-connect-flow.SETUP_ID.1 /setup/claude redirects to claude.ai's Add custom connector with …/mcp?setup=<ID>", async () => {
    const relay = createRelay();
    const response = await relay.call("/setup/claude");
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe("https://claude.ai/customize/connectors");
    expect(location.searchParams.get("modal")).toBe("add-custom-connector");
    expect(location.searchParams.get("connectorName")).toBe("Kaption");
    expect(location.searchParams.get("connectorUrl")).toMatch(/^https:\/\/mcp\.kaptionai\.com\/mcp\?setup=[a-z2-7]{40}$/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("mcp-connect-flow.SETUP_ID.2 POST /setup answers the ID, both links and the expiry; CORS only for kaptionai.com", async () => {
    const relay = createRelay();
    const response = await relay.call("/setup", { method: "POST", headers: { Origin: "https://kaptionai.com" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://kaptionai.com");
    const body = (await response.json()) as Record<string, any>;
    expect(body.connectorUrl).toBe(`${ORIGIN}/mcp?setup=${body.id}`);
    expect(body.claudeUrl).toContain(encodeURIComponent(body.connectorUrl));
    expect(body.expiresAt - Date.now()).toBeGreaterThan(7 * 86_400_000 - 5_000);
    const other = await relay.call("/setup", { method: "POST", headers: { Origin: "https://evil.example" } });
    expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const preflight = await relay.call("/setup", { method: "OPTIONS", headers: { Origin: "https://www.kaptionai.com" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://www.kaptionai.com");
  });

  it("mcp-connect-flow.SETUP_ID.3 40 base32 characters, signed by the relay; a changed or foreign ID is refused", async () => {
    const info = await mintSetupId(SECRET);
    expect(info.id).toMatch(/^[a-z2-7]{40}$/);
    expect(info.id.length).toBe(SETUP_ID_LENGTH);
    expect((await readSetupId(SECRET, info.id.toUpperCase()))?.id).toBe(info.id);
    const flipped = info.id.slice(0, 5) + (info.id[5] === "a" ? "b" : "a") + info.id.slice(6);
    expect(await readSetupId(SECRET, flipped)).toBeNull();
    expect(await readSetupId("another-secret", info.id)).toBeNull();
    for (const bad of ["", "abc", "a".repeat(40), null, 7]) expect(await readSetupId(SECRET, bad)).toBeNull();
    const ids = new Set(await Promise.all(Array.from({ length: 50 }, async () => (await mintSetupId(SECRET)).id)));
    expect(ids.size).toBe(50);
  });

  it("mcp-connect-flow.SETUP_ID.5 30 IDs per address in 10 minutes, then 429", async () => {
    const relay = createRelay();
    for (let i = 0; i < SETUP_MINT_POLICY.limit; i++) expect((await relay.call("/setup/claude")).status).toBe(302);
    expect((await relay.call("/setup/claude")).status).toBe(429);
    expect((await relay.call("/setup", { method: "POST" })).status).toBe(429);
    expect((await relay.call("/setup/claude", undefined, "203.0.113.9")).status).toBe(302);
  });

  it("mcp-connect-flow.SETUP_ID.6 making an ID writes nothing but the rate counter", async () => {
    const relay = createRelay();
    await websiteId(relay);
    const { keys } = await relay.kv.list({ prefix: "setup" });
    expect(keys).toEqual([]);
  });
});

describe("mcp-connect-flow.SETUP_FLAG.3 the relay's gate", () => {
  it("mcp-connect-flow.SETUP_FLAG.3 on: every ID; off or unset: preview IDs only; kill: none", async () => {
    const plain = await mintSetupId(SECRET);
    const preview = await mintSetupId(SECRET, { preview: true });
    expect(setupSignInOn("on", plain)).toBe(true);
    expect(setupSignInOn("off", plain)).toBe(false);
    expect(setupSignInOn(undefined, plain)).toBe(false);
    expect(setupSignInOn(undefined, preview)).toBe(true);
    expect(setupSignInOn("kill", preview)).toBe(false);
  });

  it("mcp-connect-flow.SETUP_SIGNIN.1 with the gate off a plain ID's sign-in is today's page (start refuses)", async () => {
    const relay = createRelay();
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    expect(page.searchParams.get("_setup")).toMatch(/^[a-z2-7]{40}$/);
    expect((await startPage(relay, page)).response.status).toBe(404);
  });
});

describe("mcp-connect-flow.SETUP_SIGNIN the sign-in page", () => {
  it("mcp-connect-flow.SETUP_SIGNIN.1 the setup ID comes from the resource Claude names; a forged _setup is dropped", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const id = await websiteId(relay);
    expect((await openSignIn(relay, clientId, id)).searchParams.get("_setup")).toBe(id);
    expect((await openSignIn(relay, clientId, null)).searchParams.get("_setup")).toBeNull();
    const forged = (await openSignIn(relay, clientId, "x".repeat(40))).searchParams.get("_setup");
    expect(forged).toBeNull();
  });

  it("mcp-connect-flow.SETUP_SIGNIN.7 each opening is an attempt: id, 8-character code, the app, an HttpOnly secret", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const first = await startPage(relay, page);
    expect(first.response.status).toBe(200);
    expect(first.body).toMatchObject({ app: "Claude", maskedOwner: null });
    expect(first.body.code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(first.body.cookie).toBeUndefined();
    expect(state.cookies.get(SETUP_COOKIE)).toBe(`${first.body.attempt}.${state.cookies.get(SETUP_COOKIE)!.split(".")[1]}`);
    const second = await startPage(relay, page);
    expect(second.body.attempt).not.toBe(first.body.attempt);
    expect(claimLink(page.searchParams.get("_setup")!, first.body.attempt)).toMatch(/^kaption:\/\/claim\?setup=[a-z2-7]{40}&attempt=[\w-]+$/);
  });

  it("mcp-connect-flow.SETUP_SIGNIN.6 the page waits until Kaption approves", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const started = await startPage(relay, page);
    expect((await poll(relay, page, started.body.attempt)).body).toEqual({ ok: true, status: "waiting" });
  });
});

describe("mcp-connect-flow.SETUP_CLAIM claims and the finished sign-in", () => {
  it("mcp-connect-flow.SETUP_CLAIM.2-3 a claim with a proven phone approves the attempt; the page finishes the OAuth request", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const { clientId, claimed, done } = await connectThroughSetup(relay, await websiteId(relay), PHONE, "ABCD2345");
    expect(claimed.response.status).toBe(200);
    expect(claimed.body).toEqual({ ok: true, app: "Claude", masked: "+1 ••• 0123" });
    expect(done.response.status).toBe(200);
    expect(done.body.status).toBe("done");
    expect(done.body.redirectTo).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
    // The token belongs to the approving phone.
    const token = await tokenFor(relay, done.body.redirectTo, clientId);
    const unwrapped = await state.env.OAUTH_PROVIDER.unwrapToken(token);
    expect(unwrapped.grant.props.accountRef).toBe(await deriveAccountRef(PHONE, "phone-ref-secret"));
  });

  it("mcp-connect-flow.SETUP_CLAIM.2 the connect code is spent, and must be the JWT's own phone", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const started = await startPage(relay, page);
    // Another number's code with this JWT: refused, nothing approved.
    const mismatch = await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: await connectCode(relay, OTHER, "WXYZ2345") });
    expect(mismatch.response.status).toBe(403);
    expect(mismatch.body.error).toBe("phone_mismatch");
    // No code at all, or a made-up one.
    expect((await claim(relay, PHONE, { attempt: started.body.attempt })).body.error).toBe("connect_code_expired");
    expect((await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: "ZZZZ9999" })).body.error).toBe("connect_code_expired");
    expect((await poll(relay, page, started.body.attempt)).body.status).toBe("waiting");
    // A code works once.
    const code = await connectCode(relay, PHONE, "ABCD2345");
    expect((await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: code })).response.status).toBe(200);
    expect((await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: code })).body.error).toBe("connect_code_expired");
  });

  it("mcp-connect-flow.SETUP_CLAIM.2 no JWT, no claim", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const response = await relay.call("/ext/setup/claim", json({ attempt: "a".repeat(24), connectCode: "ABCD2345" }));
    expect(response.status).toBe(401);
  });

  it("mcp-connect-flow.SETUP_CLAIM.4 the first claim ties the ID to the phone; another number is refused, the same one may sign in again", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const id = await websiteId(relay);
    const first = await connectThroughSetup(relay, id, PHONE, "ABCD2345");
    expect(first.done.body.status).toBe("done");

    // Someone else's Claude with the same address: their number is refused.
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, id);
    const started = await startPage(relay, page);
    expect(started.body.maskedOwner).toBe("+1 ••• 0123");
    const refused = await claim(relay, OTHER, { attempt: started.body.attempt, connectCode: await connectCode(relay, OTHER, "WXYZ2345") });
    expect(refused.response.status).toBe(409);
    expect(refused.body.error).toBe("setup_taken");
    expect((await poll(relay, page, started.body.attempt)).body.status).toBe("waiting");

    // The owner signs in again (an expired token): fine.
    const again = await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: await connectCode(relay, PHONE, "QRST2345") });
    expect(again.response.status).toBe(200);
    expect((await poll(relay, page, started.body.attempt)).body.status).toBe("done");
  });

  it("mcp-connect-flow.SETUP_CLAIM.6 only the browser that opened the attempt finishes it, and only once", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const started = await startPage(relay, page);
    await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: await connectCode(relay, PHONE, "ABCD2345") });
    const cookie = state.cookies.get(SETUP_COOKIE)!;
    // Another browser (no cookie, or a made-up secret): nothing.
    state.cookies.delete(SETUP_COOKIE);
    expect((await poll(relay, page, started.body.attempt)).response.status).toBe(403);
    state.cookies.set(SETUP_COOKIE, `${started.body.attempt}.not-the-secret`);
    expect((await poll(relay, page, started.body.attempt)).response.status).toBe(410);
    // The page that opened it: done, once.
    state.cookies.set(SETUP_COOKIE, cookie);
    expect((await poll(relay, page, started.body.attempt)).body.status).toBe("done");
    state.cookies.set(SETUP_COOKIE, cookie);
    expect((await poll(relay, page, started.body.attempt)).response.status).toBe(410);
    // A finished attempt can't be claimed again.
    const late = await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: await connectCode(relay, PHONE, "QRST2345") });
    expect(late.body.error).toBe("setup_expired");
  });

  it("mcp-connect-flow.SETUP_CLAIM.7 the ID alone grants nothing: without a claim no sign-in finishes", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const started = await startPage(relay, page);
    for (let i = 0; i < 3; i++) expect((await poll(relay, page, started.body.attempt)).body.status).toBe("waiting");
    // A forged oauthReqInfo can't finish someone's approved attempt either.
    await claim(relay, PHONE, { attempt: started.body.attempt, connectCode: await connectCode(relay, PHONE, "ABCD2345") });
    const forged = await relay.call("/authorize/setup/poll", json({ attempt: started.body.attempt, oauthReqInfo: "e30=.deadbeef" }));
    expect(forged.status).toBe(400);
  });

  it("mcp-connect-flow.SETUP_APP.6 the setup code names the attempt (another computer)", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const started = await startPage(relay, page);
    const auth = { Authorization: `Bearer ${await kaptionJwt(PHONE)}` };
    const lookup = await relay.call("/ext/setup/lookup", json({ code: started.body.code.toLowerCase() }, auth));
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toEqual({ ok: true, app: "Claude", taken: false, approved: false });
    const claimed = await claim(relay, PHONE, { code: started.body.code, connectCode: await connectCode(relay, PHONE, "ABCD2345"), via: "code" });
    expect(claimed.response.status).toBe(200);
    expect((await poll(relay, page, started.body.attempt)).body.status).toBe("done");
  });

  it("mcp-connect-flow.SETUP_CLAIM.5 unknown attempts and codes are refused and counted per account", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const auth = { Authorization: `Bearer ${await kaptionJwt(PHONE)}` };
    for (let i = 0; i < 20; i++) {
      const response = await relay.call("/ext/setup/lookup", json({ code: "ABCD-2345" }, auth));
      expect(response.status).toBe(404);
    }
    expect((await relay.call("/ext/setup/lookup", json({ code: "ABCD-2345" }, auth))).status).toBe(429);
  });

  it("mcp-connect-flow.SETUP_ID.4 an ID nobody approved stops working after 7 days; an approved one keeps working", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
      const relay = createRelay({ MCP_SETUP_ID: "on" });
      const unused = await websiteId(relay);
      const used = await websiteId(relay);
      expect((await connectThroughSetup(relay, used, PHONE, "ABCD2345")).done.body.status).toBe("done");
      vi.setSystemTime(new Date("2026-12-08T12:00:01Z"));
      const clientId = await registerClaude(relay);
      expect((await startPage(relay, await openSignIn(relay, clientId, unused))).response.status).toBe(410);
      expect((await startPage(relay, await openSignIn(relay, clientId, used))).response.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mcp-connect-flow.SETUP_CLAIM.8 routing after the claim", () => {
  it("mcp-connect-flow.SETUP_CLAIM.8 the phone's token reaches the tools on ?setup=; another number's token is refused there", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const id = await websiteId(relay);
    const mine = await connectThroughSetup(relay, id, PHONE, "ABCD2345");
    const token = await tokenFor(relay, mine.done.body.redirectTo, mine.clientId);
    const call = (bearer: string) => relay.call(`/mcp?setup=${id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const ok = await call(token);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("mcp-tools");

    // Another number's connection (made through another setup ID) used on this address.
    const other = await connectThroughSetup(relay, await websiteId(relay), OTHER, "WXYZ2345");
    const otherToken = await tokenFor(relay, other.done.body.redirectTo, other.clientId);
    const refused = await call(otherToken);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code: string }).code).toBe("setup_other_number");
  });
});

describe("mcp-connect-flow.SETUP_KPI.1 log lines", () => {
  it("mcp-connect-flow.SETUP_KPI.1 created → signin_shown → claim_requested → claimed → oauth_completed, with no ID, code or phone", async () => {
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const id = await websiteId(relay);
    const { started } = await connectThroughSetup(relay, id, PHONE, "ABCD2345");
    const setupLines = state.logs.filter((line) => line.startsWith("[setup]"));
    expect(setupLines).toEqual([
      "[setup] created redirect",
      "[setup] signin_shown",
      "[setup] claim_requested desktop",
      "[setup] claimed desktop",
      "[setup] oauth_completed desktop",
    ]);
    // mcp-connect-flow.SAFETY.3
    for (const line of state.logs) {
      expect(line).not.toContain(id);
      expect(line).not.toContain(PHONE);
      expect(line).not.toContain(started.body.attempt);
      expect(line).not.toContain(started.body.code.replace("-", ""));
    }
    expect(setupKpiLine("claim_refused", "setup_taken <x>")).toBe("[setup] claim_refused setup_takenx");
  });
});

// ─── SETUP_KPI.4-6 the funnel in GA4 ─────────────────────────────────────────────────────

/** The website's click id (mcp_connect_click's setup_ref), as kaptionai.com appends it to /setup/claude. */
const REF = "0b7e5c1a-3f2d-4c8e-9a1b-2c3d4e5f6a7b";
const MP_SECRET = "mp-api-secret-test";

type Ga4Hit = { url: URL; body: { client_id: string; events: { name: string; params: Record<string, unknown> }[] } };

/** Intercepts GA4 Measurement Protocol requests (everything else goes to the real fetch). */
function captureGa4(options: { fail?: boolean } = {}) {
  const hits: Ga4Hit[] = [];
  const raw: string[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "www.google-analytics.com") return original(input, init);
    raw.push(`${url.href}\n${String(init?.body)}`);
    hits.push({ url, body: JSON.parse(String(init?.body)) });
    if (options.fail) throw new Error("GA4 unreachable");
    return new Response(null, { status: 204 });
  });
  return { hits, raw, names: () => hits.map((hit) => hit.body.events[0].name) };
}

/** A setup ID from the website's link with its query (?ref=…&lang=…). */
async function websiteIdWith(relay: Relay, query: string): Promise<string> {
  const response = await relay.call(`/setup/claude${query}`);
  expect(response.status).toBe(302);
  const address = new URL(new URL(response.headers.get("Location")!).searchParams.get("connectorUrl")!);
  return address.searchParams.get("setup")!;
}

/** The page's navigator.sendBeacon (a JSON Blob, or text). */
function beacon(relay: Relay, body: Record<string, unknown>, contentType = "application/json", ip?: string) {
  return relay.call("/authorize/setup/event", { method: "POST", headers: { "Content-Type": contentType }, body: JSON.stringify(body) }, ip);
}

/** mcp-connect-flow.SETUP_KPI.5 — none of these ever reaches GA4. */
function expectNothingSensitive(raw: string[], secrets: string[]) {
  const sent = raw.join("\n");
  for (const secret of secrets.filter(Boolean)) expect(sent).not.toContain(secret);
}

describe("mcp-connect-flow.SETUP_KPI.4-6 the setup funnel in GA4", () => {
  it("mcp-connect-flow.SETUP_KPI.4 without GA4_MP_API_SECRET nothing is sent; the log lines stay", async () => {
    const ga = captureGa4();
    const relay = createRelay({ MCP_SETUP_ID: "on" });
    const id = await websiteIdWith(relay, `?lang=pt&ref=${REF}`);
    const { started, done } = await connectThroughSetup(relay, id, PHONE, "ABCD2345", `&lang=pt&ref=${REF}`);
    expect(done.body.status).toBe("done");
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt: started.body.attempt })).status).toBe(204);
    expect(ga.hits).toEqual([]);
    expect(state.logs.filter((line) => line.startsWith("[setup]"))).toHaveLength(5);
  });

  it("mcp-connect-flow.SETUP_KPI.4-5 each step is sent as mcp_setup_<step> with via, the website's ref, lang and app; client_id is the ref", async () => {
    const ga = captureGa4();
    const relay = createRelay({ MCP_SETUP_ID: "on", GA4_MP_API_SECRET: MP_SECRET });
    const id = await websiteIdWith(relay, `?lang=pt&ref=${REF}`);
    const { started, done } = await connectThroughSetup(relay, id, PHONE, "ABCD2345", `&lang=pt&ref=${REF}`);
    expect(done.body.status).toBe("done");
    expect(ga.names()).toEqual([
      "mcp_setup_created",
      "mcp_setup_signin_shown",
      "mcp_setup_claim_requested",
      "mcp_setup_claimed",
      "mcp_setup_oauth_completed",
    ]);
    for (const hit of ga.hits) {
      expect(hit.url.origin + hit.url.pathname).toBe("https://www.google-analytics.com/mp/collect");
      expect(hit.url.searchParams.get("measurement_id")).toBe("G-48T4DRM70E");
      expect(hit.url.searchParams.get("api_secret")).toBe(MP_SECRET);
      expect(hit.body.client_id).toBe(REF);
      expect(hit.body.events).toHaveLength(1);
    }
    const common = { setup_ref: REF, lang: "pt", app: "claude", engagement_time_msec: 1 };
    expect(ga.hits.map((hit) => hit.body.events[0].params)).toEqual([
      { ...common, via: "redirect" },
      { ...common },
      { ...common, via: "desktop" },
      { ...common, via: "desktop" },
      { ...common, via: "desktop" },
    ]);
    // The log lines are unchanged (SETUP_KPI.1).
    expect(state.logs.filter((line) => line.startsWith("[setup]"))).toEqual([
      "[setup] created redirect",
      "[setup] signin_shown",
      "[setup] claim_requested desktop",
      "[setup] claimed desktop",
      "[setup] oauth_completed desktop",
    ]);
    expectNothingSensitive(ga.raw, [id, PHONE, started.body.attempt, started.body.code, started.body.code.replace("-", ""), "ABCD2345", "198.51.100.7"]);
  });

  it("mcp-connect-flow.SETUP_KPI.4-5 a refused claim is mcp_setup_claim_refused with its reason; no ref → one opaque UUID per setup ID", async () => {
    const ga = captureGa4();
    const relay = createRelay({ MCP_SETUP_ID: "on", GA4_MP_API_SECRET: MP_SECRET });
    const id = await websiteId(relay);
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, id);
    const started = await startPage(relay, page);
    const refused = await claim(relay, PHONE, { code: started.body.code, connectCode: "WXYZ2345", via: "code" });
    expect(refused.response.status).toBe(400);
    expect(ga.names()).toEqual(["mcp_setup_created", "mcp_setup_signin_shown", "mcp_setup_claim_requested", "mcp_setup_claim_refused"]);
    expect(ga.hits[3].body.events[0].params).toEqual({ app: "claude", via: "code", reason: "connect_code_expired", engagement_time_msec: 1 });
    const ids = new Set(ga.hits.map((hit) => hit.body.client_id));
    expect(ids.size).toBe(1);
    const [only] = [...ids];
    expect(only).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // Another setup ID gets another client id.
    const ga2Start = ga.hits.length;
    await websiteId(relay);
    expect(ga.hits[ga2Start].body.client_id).not.toBe(only);
    expectNothingSensitive(ga.raw, [id, PHONE, started.body.attempt, started.body.code, started.body.code.replace("-", ""), "198.51.100.7"]);
  });

  it("mcp-connect-flow.SETUP_KPI.4 GA4 failing changes no answer", async () => {
    captureGa4({ fail: true });
    const relay = createRelay({ MCP_SETUP_ID: "on", GA4_MP_API_SECRET: MP_SECRET });
    const id = await websiteIdWith(relay, `?ref=${REF}`);
    const { started, claimed, done } = await connectThroughSetup(relay, id, PHONE, "ABCD2345", `&ref=${REF}`);
    expect(started.response.status).toBe(200);
    expect(claimed.response.status).toBe(200);
    expect(done.body.status).toBe("done");
  });

  it("mcp-connect-flow.SETUP_KPI.6 the page's clicks: only the allowlisted names, only with the attempt's cookie, forwarded with store", async () => {
    const ga = captureGa4();
    const relay = createRelay({ MCP_SETUP_ID: "on", GA4_MP_API_SECRET: MP_SECRET });
    const id = await websiteIdWith(relay, `?lang=es&ref=${REF}`);
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, id, `&lang=es&ref=${REF}`);
    const started = await startPage(relay, page);
    const attempt = started.body.attempt as string;
    const before = ga.hits.length;

    for (const name of ["mcp_setup_evil", "page_view", "mcp_setup_claimed", "", 7]) {
      expect((await beacon(relay, { name, attempt })).status).toBe(400);
    }
    expect((await beacon(relay, { name: "mcp_setup_install_click", attempt, store: "playstore" })).status).toBe(400);
    expect((await beacon(relay, { name: "mcp_setup_install_click", attempt })).status).toBe(400);
    // An attempt this browser didn't open; no cookie; a forged browser secret.
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt: "x".repeat(24) })).status).toBe(403);
    const cookie = state.cookies.get(SETUP_COOKIE)!;
    state.cookies.delete(SETUP_COOKIE);
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt })).status).toBe(403);
    state.cookies.set(SETUP_COOKIE, `${attempt}.forged-secret`);
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt })).status).toBe(410);
    state.cookies.set(SETUP_COOKIE, cookie);
    expect(ga.hits.length).toBe(before);

    expect((await beacon(relay, { name: "mcp_setup_install_click", attempt, store: "mac" })).status).toBe(204);
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt }, "text/plain;charset=UTF-8")).status).toBe(204);
    expect((await beacon(relay, { name: "mcp_setup_approve_web_click", attempt })).status).toBe(204);
    const clicks = ga.hits.slice(before);
    expect(clicks.map((hit) => hit.body.events[0].name)).toEqual(["mcp_setup_install_click", "mcp_setup_open_kaption", "mcp_setup_approve_web_click"]);
    const common = { setup_ref: REF, lang: "es", app: "claude", engagement_time_msec: 1 };
    expect(clicks.map((hit) => hit.body.events[0].params)).toEqual([{ ...common, store: "mac" }, common, common]);
    expect(clicks.every((hit) => hit.body.client_id === REF)).toBe(true);
    expectNothingSensitive(ga.raw, [id, PHONE, attempt, started.body.code, started.body.code.replace("-", ""), cookie.split(".")[1], "198.51.100.7"]);
  });

  it("mcp-connect-flow.SETUP_KPI.6 click beacons are limited per network address", async () => {
    captureGa4();
    const relay = createRelay({ MCP_SETUP_ID: "on", GA4_MP_API_SECRET: MP_SECRET });
    const clientId = await registerClaude(relay);
    const page = await openSignIn(relay, clientId, await websiteId(relay));
    const attempt = (await startPage(relay, page)).body.attempt as string;
    for (let i = 0; i < SETUP_EVENT_POLICY.limit; i++) {
      expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt })).status).toBe(204);
    }
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt })).status).toBe(429);
    expect((await beacon(relay, { name: "mcp_setup_open_kaption", attempt }, "application/json", "203.0.113.9")).status).toBe(204);
  });
});
