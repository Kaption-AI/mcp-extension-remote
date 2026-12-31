/** claude-directory (features/mcp-relay/claude-directory.feature.yaml) — driven through a real MCP client and the real OAuth library. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const served = vi.hoisted(() => [] as Array<{ cls: string; path: string; binding?: string }>);
vi.mock("agents/mcp", () => ({
  McpAgent: class McpAgent {
    props: unknown;
    constructor(public ctx: unknown, public env: unknown) {}
    static serve(path: string, options?: { binding?: string }) {
      served.push({ cls: this.name, path, binding: options?.binding });
      return { fetch: async () => new Response(`${this.name} ${path}`) };
    }
    static serveSSE() {
      return { fetch: async () => new Response("sse") };
    }
  },
}));
vi.mock("./otp", async (original) => ({
  ...(await original<typeof import("./otp")>()),
  sanitizeAccountRefForLog: (ref: string) => ref,
}));
const apiMode = vi.hoisted(() => ({ asked: 0 }));
vi.mock("./api-mode", async (original) => ({
  ...(await original<typeof import("./api-mode")>()),
  apiModeOnForAccount: vi.fn(async () => { apiMode.asked++; return true; }),
}));

import {
  CALL_RECORDING_NOTICE, CLAUDE_DIRECTORY_PATH, DIRECTORY_EXCLUDED_TOOLS, DIRECTORY_TOOL_NAMES, directoryCall, isDirectoryResource,
} from "./claude-directory";
import { ClaudeDirectoryMCP } from "./claude-directory-mcp";
import { buildOAuthOptions, canonicalResource, createFetchHandler } from "./index";
import { RelayMCP } from "./relay-mcp";
import { readManageFeatures } from "./manage-kaption";
import { FakeKV } from "./test-support/fake-kv";
import { CLOUD_TOOLS } from "./tools";

const ORIGIN = "https://mcp.kaptionai.com";
const relayed: Array<{ method: string; params: Record<string, unknown> }> = [];

/** Every feature on: the widest list an account can get. */
const ALL_FEATURES = new Proxy({}, { get: () => true, has: () => true });

async function session(cls: typeof RelayMCP) {
  const env = {
    OAUTH_KV: new FakeKV(),
    USAGE_LEDGER_ENABLED: "off",
    MCP_APPS_CARDS: "off",
    RELAY_ROOM: {
      idFromName: (name: string) => name,
      get: () => ({
        watchManage: async () => readManageFeatures(ALL_FEATURES),
        meteringPhone: async () => "15555550100",
        handleMcpRequestSettled: async (method: string, params: Record<string, unknown>) => {
          relayed.push({ method, params });
          return { ok: true, result: { ok: true } };
        },
      }),
    },
  };
  const agent = new cls({ id: { toString: () => "cd".repeat(32) }, waitUntil: () => undefined } as any, env as any);
  (agent as any).props = { accountRef: "acct_test" };
  await agent.init();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await (agent as any).server.connect(serverT);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(clientT);
  return { client, tools: (await client.listTools()).tools };
}

beforeEach(() => { relayed.length = 0; apiMode.asked = 0; });

describe("claude-directory.TOOLS", () => {
  it("TOOLS.1-2 the allowlist and the reasons cover every cloud tool exactly once", () => {
    const names = [...DIRECTORY_TOOL_NAMES, ...Object.keys(DIRECTORY_EXCLUDED_TOOLS)];
    expect([...names].sort()).toEqual(CLOUD_TOOLS.map((t) => t.name).sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it("TOOLS.1, SESSION.2 lists exactly the allowlist with every feature on, and no API links", async () => {
    const { tools } = await session(ClaudeDirectoryMCP);
    expect(tools.map((t) => t.name).sort()).toEqual([...DIRECTORY_TOOL_NAMES].sort());
    expect(apiMode.asked).toBe(0);
  });

  it("ADDRESS.1 /mcp still lists every cloud tool, with its descriptions and modes as they were", async () => {
    const { tools, client } = await session(RelayMCP);
    const names = tools.map((t) => t.name);
    for (const tool of CLOUD_TOOLS) expect(names).toContain(tool.name);
    expect(names).toContain("create_api_app_link");
    const recordings = tools.find((t) => t.name === "call_recordings")!;
    expect(recordings.description).toBe(CLOUD_TOOLS.find((t) => t.name === "call_recordings")!.description);
    await client.callTool({ name: "manage_scheduled_messages", arguments: { action: "cancel", mode: "local", id: "m1" } });
    expect(relayed.at(-1)?.params).toMatchObject({ action: "cancel", mode: "local" });
  });

  it("no listed text names a tool that is not there or the local mode", async () => {
    const { tools } = await session(ClaudeDirectoryMCP);
    const text = JSON.stringify(tools);
    for (const name of [...Object.keys(DIRECTORY_EXCLUDED_TOOLS), "create_api_app_link"]) expect(text).not.toMatch(new RegExp(`\\b${name}\\b`));
    expect(text).not.toMatch(/mode \\"local|From this computer|from the user's own WhatsApp number/);
  });

  it("TOOLS.3 calling an excluded tool reaches nothing", async () => {
    const { client } = await session(ClaudeDirectoryMCP);
    for (const name of Object.keys(DIRECTORY_EXCLUDED_TOOLS)) {
      const answer = await client.callTool({ name, arguments: {} }).catch((e) => ({ isError: true, e }));
      expect(answer.isError).toBe(true);
      expect(directoryCall(name, {})).toHaveProperty("refused");
    }
    expect(relayed).toEqual([]);
  });
});

describe("claude-directory.SCHEDULE", () => {
  it("SCHEDULE.1-2 every scheduled call is relayed in bot mode", async () => {
    const { client, tools } = await session(ClaudeDirectoryMCP);
    const calls: Array<[string, Record<string, unknown>]> = [
      ["manage_scheduled_messages", { action: "create", message: "hi", datetime: "2027-01-01T00:00:00Z", conversation_id: "15555550101@c.us" }],
      ["manage_scheduled_messages", { action: "update", id: "m1", message: "hi" }],
      ["manage_scheduled_messages", { action: "delete", id: "m1" }],
      ["list_scheduled_messages", {}],
      ["get_scheduled_message", { id: "m1" }],
    ];
    for (const [name, args] of calls) await client.callTool({ name, arguments: args });
    expect(relayed).toHaveLength(calls.length);
    for (const call of relayed) expect(call).toMatchObject({ method: "manage_scheduled_messages", params: { mode: "bot" } });
    for (const name of ["manage_scheduled_messages", "list_scheduled_messages", "get_scheduled_message"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.description).toContain("WhatsApp Business Cloud API");
      expect(tool.inputSchema.properties).not.toHaveProperty("mode");
    }
  });

  it("SCHEDULE.3 local mode, local actions, attachments and replies never reach the extension", async () => {
    const { client } = await session(ClaudeDirectoryMCP);
    for (const action of ["send_now", "cancel", "remove"]) {
      const answer = await client.callTool({ name: "manage_scheduled_messages", arguments: { action, id: "m1", mode: "local" } }).catch(() => ({ isError: true }));
      expect(answer.isError).toBe(true);
    }
    expect(relayed).toEqual([]);
    await client.callTool({
      name: "manage_scheduled_messages",
      arguments: { action: "create", mode: "local", message: "hi", datetime: "2027-01-01T00:00:00Z", conversation_id: "1@c.us", attachment: { ref: "a".repeat(64) }, reply_to: "x" },
    });
    for (const { params } of relayed) {
      expect(params.mode).toBe("bot");
      expect(params).not.toHaveProperty("attachment");
      expect(params).not.toHaveProperty("reply_to");
    }
    for (const mode of ["local", "whatsapp", "", null]) expect(directoryCall("list_scheduled_messages", { mode })).toHaveProperty("refused");
  });
});

describe("claude-directory settings, recordings and help", () => {
  it("SETTINGS.1 sending settings are refused; others go through", async () => {
    const { client } = await session(ClaudeDirectoryMCP);
    const refused = await client.callTool({ name: "update_kaption_settings", arguments: { id: "sending.level", value: "custom" } });
    expect(refused.isError).toBe(true);
    expect(relayed).toEqual([]);
    await client.callTool({ name: "update_kaption_settings", arguments: { id: "transcription.automatic", value: false } });
    expect(relayed.map((r) => r.params.id)).toEqual(["transcription.automatic"]);
  });

  it("RECORDINGS.1 says the other people are not notified by Kaption and must be told", async () => {
    const { tools } = await session(ClaudeDirectoryMCP);
    const tool = tools.find((t) => t.name === "call_recordings")!;
    expect(tool.description).toContain(CALL_RECORDING_NOTICE);
    expect(CALL_RECORDING_NOTICE).toMatch(/does not notify the other people/);
    expect(CALL_RECORDING_NOTICE).toMatch(/must tell every participant and get their consent/);
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("HELP.1 no suggested prompts, by tool or by MCP prompts", async () => {
    const { client } = await session(ClaudeDirectoryMCP);
    const before = relayed.length;
    expect((await client.listPrompts()).prompts).toEqual([]);
    const answer = await client.callTool({ name: "kaption_help", arguments: { action: "prompts" } }).catch(() => ({ isError: true }));
    expect(answer.isError).toBe(true);
    expect(relayed.length).toBe(before);
  });
});

describe("claude-directory.ADDRESS", () => {
  const env = () => ({ OAUTH_KV: new FakeKV(), EPHEMERAL_STATE_SECRET: "s", INTERNAL_API_KEY: "k" }) as any;
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as any;
  const handler = createFetchHandler({ fetch: async (r: Request) => new Response(r.url) } as any);

  it("SESSION.1 has its own class and binding, and is matched before /mcp", () => {
    expect(served).toContainEqual({ cls: "ClaudeDirectoryMCP", path: CLAUDE_DIRECTORY_PATH, binding: "CLAUDE_DIRECTORY_MCP" });
    expect(served).toContainEqual({ cls: "RelayMCP", path: "/mcp", binding: undefined });
    const routes = Object.keys(buildOAuthOptions(ORIGIN, {}).apiHandlers!);
    expect(routes.indexOf(CLAUDE_DIRECTORY_PATH)).toBeLessThan(routes.indexOf("/mcp"));
  });

  it("ADDRESS.2 without a token answers 401 with metadata that names this address; /mcp's is unchanged", async () => {
    for (const path of [CLAUDE_DIRECTORY_PATH, "/mcp"]) {
      const res = await handler(new Request(`${ORIGIN}${path}`, { method: "POST" }), env(), ctx);
      expect(res.status).toBe(401);
      const metadata = /resource_metadata="([^"]+)"/.exec(res.headers.get("WWW-Authenticate")!)![1];
      expect(metadata).toBe(`${ORIGIN}/.well-known/oauth-protected-resource${path}`);
      const body = await (await handler(new Request(metadata), env(), ctx)).json() as { resource: string };
      expect(body.resource).toBe(`${ORIGIN}${path}`);
    }
  });

  it("ADDRESS.2-3 a whole sign-in for this address works and opens this address's handler", async () => {
    const e = env();
    const redirect = "https://claude.ai/api/mcp/auth_callback";
    const verifier = "v".repeat(64);
    const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const reg = await (await handler(new Request(`${ORIGIN}/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    }), e, ctx)).json() as { client_id: string };
    const resource = `${ORIGIN}${CLAUDE_DIRECTORY_PATH}`;
    let seen: URL | null = null;
    const signIn = createFetchHandler({
      fetch: async (r: Request, en: any) => {
        seen = new URL(r.url);
        const request = await en.OAUTH_PROVIDER.parseAuthRequest(r);
        const { redirectTo } = await en.OAUTH_PROVIDER.completeAuthorization({
          request, userId: "acct_test", metadata: {}, scope: ["kaption:access"], props: { accountRef: "acct_test" },
        });
        return new Response(redirectTo);
      },
    } as any);
    const authorize = new URL(`${ORIGIN}/authorize`);
    for (const [k, v] of Object.entries({
      response_type: "code", client_id: reg.client_id, redirect_uri: redirect, scope: "kaption:access", state: "s",
      code_challenge: challenge, code_challenge_method: "S256", resource,
    })) authorize.searchParams.set(k, v);
    const code = new URL(await (await signIn(new Request(authorize), e, ctx)).text()).searchParams.get("code")!;
    expect(seen!.searchParams.get("_directory")).toBe("1");
    const token = await (await handler(new Request(`${ORIGIN}/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier, resource }).toString(),
    }), e, ctx)).json() as { access_token: string; refresh_token: string };
    const open = async (path: string, t: string) =>
      (await handler(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Authorization: `Bearer ${t}` } }), e, ctx)).text();
    expect(await open(CLAUDE_DIRECTORY_PATH, token.access_token)).toBe(`ClaudeDirectoryMCP ${CLAUDE_DIRECTORY_PATH}`);
    const renewed = await (await handler(new Request(`${ORIGIN}/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refresh_token, client_id: reg.client_id, resource }).toString(),
    }), e, ctx)).json() as { access_token: string };
    expect(await open(CLAUDE_DIRECTORY_PATH, renewed.access_token)).toBe(`ClaudeDirectoryMCP ${CLAUDE_DIRECTORY_PATH}`);
    expect(await open("/mcp", renewed.access_token)).toBe("RelayMCP /mcp");
  });

  it("CONSENT.1 the marker comes only from the relay", async () => {
    expect(isDirectoryResource(`${ORIGIN}/mcp`)).toBe(false);
    expect(isDirectoryResource(`${ORIGIN}${CLAUDE_DIRECTORY_PATH}/`)).toBe(true);
    expect(isDirectoryResource("nonsense")).toBe(false);
    expect(canonicalResource(`${ORIGIN}${CLAUDE_DIRECTORY_PATH}`)).toBe(`${ORIGIN}/mcp`);
    expect(canonicalResource(`https://evil.example${CLAUDE_DIRECTORY_PATH}`)).toBe(`https://evil.example${CLAUDE_DIRECTORY_PATH}`);
  });
});
