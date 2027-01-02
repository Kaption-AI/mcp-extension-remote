/**
 * mcp-chatgpt-plugin (Kaption's features/mcp/mcp-chatgpt-plugin.feature.yaml) — connecting through Kaption's ChatGPT
 * plugin, over the REAL OAuth library (FakeKV) and the real sign-in page. Fictional 555 numbers.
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
  headers: async () => new Headers({ "cf-connecting-ip": "198.51.100.7" }),
}));

import { createFetchHandler } from "./index";
import { deriveAccountRef, sealState } from "./otp";
import { FakeKV } from "./test-support/fake-kv";
import type { Env } from "./types";
import { SETUP_MINT_POLICY, readSetupId } from "./setup-id";
import { SETUP_COOKIE } from "./setup-signin";
import { CONNECT_COOKIE } from "./connect-code";
import { CHATGPT_PLUGIN_URL, CHATGPT_PLUGINS_URL, PLUGIN_SENT_MS, goDestination, goLeaves, goPlugin, pluginAsk } from "./connect-flow-v2";
import { CHATGPT_SETUP_PREVIEW_COOKIE, chatgptPluginOn, chatgptSetupOn, plainAddress } from "./chatgpt-plugin";
import AuthorizePage from "@/app/authorize/page";
import SetupSignIn from "@/app/authorize/SetupSignIn";
import { POST as rememberPost } from "@/app/connect/remember/route";
import { POST as startPost } from "@/app/authorize/setup/start/route";
import { POST as pollPost } from "@/app/authorize/setup/poll/route";

const ORIGIN = "https://mcp.kaptionai.com";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector/oauth/abc123";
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
    "/connect/remember": rememberPost,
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

async function register(relay: Relay, redirect: string, name: string): Promise<string> {
  const response = await relay.call("/register", json({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }));
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** Connect pressed in the app: what the sign-in page is asked to show. */
async function open(relay: Relay, options: { redirect?: string; name?: string; resource?: string | null; extra?: string } = {}) {
  const redirect = options.redirect ?? CHATGPT_REDIRECT;
  const clientId = await register(relay, redirect, options.name ?? "ChatGPT");
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirect, state: "st-1",
    code_challenge: await challenge(), code_challenge_method: "S256",
    ...(options.resource === null ? {} : { resource: options.resource ?? `${ORIGIN}/mcp` }),
  });
  const response = await relay.call(`/authorize?${params}${options.extra ?? ""}`, { headers: { accept: "text/html" } });
  expect(response.status).toBe(200);
  const url = new URL(relay.pages.at(-1)!);
  const tree = await AuthorizePage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
  const setup = find(tree);
  return { clientId, url, setupId: (setup?.setupId as string | undefined) ?? null, cold: setup?.cold as boolean | undefined };
}

function find(node: any): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null;
  if (node.type === SetupSignIn) return node.props;
  return find(node.props?.children);
}

const ON = { MCP_SETUP_ID: "on", MCP_CHATGPT_SETUP: "on", MCP_CHATGPT_PLUGIN: "on" } as Partial<Env>;

describe("mcp-chatgpt-plugin.RELAY the ChatGPT page leaves for the plugin", () => {
  it("mcp-chatgpt-plugin.RELAY.1-2 only a ChatGPT go=1 link that asks for it", () => {
    expect(goPlugin("?app=chatgpt&go=1&plugin=1")).toBe(true);
    for (const search of ["?app=chatgpt&go=1", "?app=claude&go=1&plugin=1", "?app=chatgpt&plugin=1", "?app=chatgpt&go=1&plugin=true"]) {
      expect(goPlugin(search)).toBe(false);
    }
    expect(CHATGPT_PLUGIN_URL).toBe("https://chatgpt.com/plugins/plugin_asdk_app_6ac31b8a40108191a3106c8b9b0c4c58");
    expect(goDestination("chatgpt", ORIGIN, "+1 ••• 0123", true)).toBe(CHATGPT_PLUGIN_URL);
    expect(goDestination("chatgpt", ORIGIN, "+1 ••• 0123")).toBe(CHATGPT_PLUGINS_URL);
    expect(goDestination("claude", ORIGIN, null, true)).toContain("https://claude.ai/");
    expect([goLeaves("chatgpt", true), goLeaves("chatgpt"), goLeaves("claude")]).toEqual([true, false, true]);
    expect([chatgptPluginOn("on"), chatgptPluginOn("off"), chatgptPluginOn(undefined)]).toEqual([true, false, false]);
  });

  it("mcp-chatgpt-plugin.RELAY.1, 3 the relay's switch decides, and the code is remembered either way", async () => {
    for (const [value, app, plugin, expected] of [
      ["on", "chatgpt", true, true], ["off", "chatgpt", true, undefined], ["on", "chatgpt", undefined, undefined], ["on", "claude", true, undefined],
    ] as const) {
      const relay = createRelay({ MCP_CHATGPT_PLUGIN: value });
      state.cookies.clear();
      const code = await connectCode(relay, PHONE, "ABCD2345");
      const response = await relay.call("/connect/remember", json({ code, v2: true, app, plugin }));
      expect(response.status).toBe(200);
      expect((await response.json() as any).plugin).toBe(expected);
      expect(state.cookies.get(CONNECT_COOKIE)).toBe(code);
    }
  });

  it("mcp-chatgpt-plugin.RELAY.4-5 older links ask by default; Set up manually, right after the plugin, doesn't; other apps never do", () => {
    const now = 1_800_000_000_000;
    for (const old of ["?app=chatgpt&go=1", "?app=chatgpt&go=1&lang=es", "?app=chatgpt"]) {
      expect(pluginAsk(old, null, now)).toBe("default");
      expect(pluginAsk(old, "garbage", now)).toBe("default");
      expect(pluginAsk(old, String(now - 1000), now)).toBeNull();
      expect(pluginAsk(old, String(now - PLUGIN_SENT_MS), now)).toBe("default");
    }
    expect(pluginAsk("?app=chatgpt&go=1&plugin=1", String(now - 1000), now)).toBe(true);
    for (const other of ["?app=other", "?app=claude&go=1", "?app=claude", "?app=other&plugin=1", "?app=claude&go=1&plugin=1", ""]) {
      expect(pluginAsk(other, null, now)).toBeNull();
    }
  });

  it("mcp-chatgpt-plugin.RELAY.4 older links need both switches, and other apps never get the plugin", async () => {
    for (const [main, byDefault, body, expected] of [
      ["on", "on", { v2: true, app: "chatgpt", plugin: "default" }, true],
      ["on", "on", { app: "chatgpt", plugin: "default" }, true],
      ["on", "off", { v2: true, app: "chatgpt", plugin: "default" }, undefined],
      ["on", undefined, { v2: true, app: "chatgpt", plugin: "default" }, undefined],
      ["off", "on", { v2: true, app: "chatgpt", plugin: "default" }, undefined],
      ["on", "off", { v2: true, app: "chatgpt", plugin: true }, true],
      ["on", "on", { v2: true, app: "chatgpt" }, undefined],
      ["on", "on", { app: "other", plugin: "default" }, undefined],
      ["on", "on", { v2: true, app: "claude", plugin: "default" }, undefined],
      ["on", "on", {}, undefined],
    ] as const) {
      const relay = createRelay({ MCP_CHATGPT_PLUGIN: main, MCP_CHATGPT_PLUGIN_DEFAULT: byDefault });
      state.cookies.clear();
      const code = await connectCode(relay, PHONE, "ABCD2345");
      const response = await relay.call("/connect/remember", json({ code, ...body }));
      expect(response.status).toBe(200);
      expect((await response.json() as any).plugin).toBe(expected);
      expect(state.cookies.get(CONNECT_COOKIE)).toBe(code);
    }
  });
});

describe("mcp-chatgpt-plugin.COLD Connect pressed in ChatGPT without a Kaption code", () => {
  it("mcp-chatgpt-plugin.COLD.1 a fresh setup ID per opening, made by the relay", async () => {
    const relay = createRelay(ON);
    const [a, b] = [await open(relay), await open(relay)];
    expect(a.cold).toBe(true);
    expect(await readSetupId(SECRET, a.setupId)).toMatchObject({ plugin: true, preview: false });
    expect(b.setupId).not.toBeNull();
    expect(b.setupId).not.toBe(a.setupId);
  });

  it("mcp-chatgpt-plugin.COLD.2 a second number's address keeps today's page, whatever the link says", async () => {
    const relay = createRelay(ON);
    for (const resource of [`${ORIGIN}/mcp?account=0123`, `${ORIGIN}/mcp?phone=15555550123`]) {
      expect((await open(relay, { resource })).setupId).toBeNull();
      expect((await open(relay, { resource, extra: "&_plain=1" })).setupId).toBeNull();
    }
    expect(plainAddress(new URL(`${ORIGIN}/authorize?resource=not-a-url`))).toBe(false);
    // No address named: the relay can't tell, so today's page.
    expect(plainAddress(new URL(`${ORIGIN}/authorize`))).toBe(false);
    expect((await open(relay, { resource: null, extra: "&_plain=1" })).setupId).toBeNull();
  });

  it("mcp-chatgpt-plugin.COLD.2 the Claude Directory address is not the plugin's: today's page", async () => {
    const relay = createRelay(ON);
    expect((await open(relay, { resource: `${ORIGIN}/mcp/claude-directory` })).setupId).toBeNull();
    expect((await open(relay, { resource: `${ORIGIN}/mcp` })).setupId).not.toBeNull();
  });

  it("mcp-chatgpt-plugin.COLD.3 off: only a preview browser; kill: nobody; the setup sign-in's own kill switch also counts", async () => {
    expect([chatgptSetupOn("on", undefined), chatgptSetupOn("off", undefined), chatgptSetupOn(undefined, undefined), chatgptSetupOn("off", "1"), chatgptSetupOn("kill", "1")])
      .toEqual([true, false, false, true, false]);
    const off = createRelay({ MCP_SETUP_ID: "on", MCP_CHATGPT_SETUP: "off" });
    expect((await open(off)).setupId).toBeNull();
    const link = await off.call("/setup/chatgpt?preview=1");
    expect(link.status).toBe(302);
    expect(link.headers.get("Location")).toBe(CHATGPT_PLUGIN_URL);
    expect(link.headers.get("Set-Cookie")).toMatch(/^kaption_chatgpt_setup=1; Path=\/authorize; .*HttpOnly; Secure; SameSite=Lax$/);
    expect((await off.call("/setup/chatgpt")).headers.get("Set-Cookie")).toBeNull();
    state.cookies.set(CHATGPT_SETUP_PREVIEW_COOKIE, "1");
    expect((await open(off)).setupId).not.toBeNull();
    expect((await open(createRelay({ ...ON, MCP_SETUP_ID: "kill" }))).setupId).toBeNull();
    expect((await open(createRelay({ ...ON, MCP_CHATGPT_SETUP: "kill" }))).setupId).toBeNull();
  });

  it("mcp-chatgpt-plugin.COLD.4 only a sign-in that returns to chatgpt.com, never an app that calls itself ChatGPT", async () => {
    const relay = createRelay(ON);
    expect((await open(relay, { redirect: CLAUDE_REDIRECT, name: "ChatGPT" })).setupId).toBeNull();
    expect((await open(relay, { redirect: "http://127.0.0.1:9999/callback", name: "ChatGPT" })).setupId).toBeNull();
  });

  it("mcp-chatgpt-plugin.COLD.5 a remembered Kaption code keeps the Connect page; a dead one doesn't", async () => {
    const relay = createRelay(ON);
    state.cookies.set(CONNECT_COOKIE, await connectCode(relay, PHONE, "ABCD2345"));
    expect((await open(relay)).setupId).toBeNull();
    state.cookies.set(CONNECT_COOKIE, "ZZZZ9999");
    expect((await open(relay)).setupId).not.toBeNull();
  });

  it("mcp-chatgpt-plugin.COLD.6 the per-network limit: past it, today's page", async () => {
    const relay = createRelay(ON);
    for (let i = 0; i < SETUP_MINT_POLICY.limit; i++) expect((await open(relay)).setupId).not.toBeNull();
    expect((await open(relay)).setupId).toBeNull();
  });

  it("mcp-chatgpt-plugin.COLD.7-8 approved with a proven phone, it finishes in ChatGPT for that phone, and is not kept for good", async () => {
    const relay = createRelay(ON);
    const { clientId, url, setupId } = await open(relay);
    const oauthReqInfo = url.searchParams.get("_oauthReqInfo");
    const started = (await (await relay.call("/authorize/setup/start", json({ setup: setupId, oauthReqInfo }))).json()) as any;
    expect(started).toMatchObject({ app: "ChatGPT", maskedOwner: null });
    const claim = async (body: Record<string, unknown>) =>
      relay.call("/ext/setup/claim", json({ attempt: started.attempt, via: "extension", ...body }, { Authorization: `Bearer ${await kaptionJwt(PHONE)}` }));
    const poll = async () => (await relay.call("/authorize/setup/poll", json({ attempt: started.attempt, oauthReqInfo }))).json() as Promise<any>;
    // Nothing is approved by the attempt alone, nor with another number's code.
    expect((await claim({})).status).toBe(400);
    expect((await claim({ connectCode: await connectCode(relay, OTHER, "WXYZ2345") })).status).toBe(403);
    expect((await poll()).status).toBe("waiting");
    expect((await claim({ connectCode: await connectCode(relay, PHONE, "ABCD2345") })).status).toBe(200);
    // Another browser holding the attempt but not its secret gets nothing.
    const cookie = state.cookies.get(SETUP_COOKIE)!;
    state.cookies.set(SETUP_COOKIE, `${started.attempt}.not-the-secret`);
    expect((await poll()).redirectTo).toBeUndefined();
    state.cookies.set(SETUP_COOKIE, cookie);
    const done = await poll();
    expect(done.redirectTo).toMatch(/^https:\/\/chatgpt\.com\/connector\/oauth\/abc123\?code=/);
    expect(state.logs).toContain("[connection] created source=chatgpt_plugin");
    const accountRef = (await deriveAccountRef(PHONE, "phone-ref-secret"))!;
    const { items } = await state.env.OAUTH_PROVIDER.listUserGrants(accountRef);
    expect(items[0]).toMatchObject({ clientId, metadata: { setup: true, source: "chatgpt_plugin" } });
    const stored = await relay.kv.list({ prefix: "setup:" });
    expect(stored.keys).toHaveLength(1);
    expect((stored.keys[0] as any).expiration).toBeTruthy();
  });
});
