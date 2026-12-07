/**
 * unified-mcp.BRIDGE.3, 5 — the cloud relay's unified family (query's network and account): listed only while a signed-in
 * socket of the account said features.desktop_mcp_native true; a call that uses it goes to that socket; every other
 * call keeps today's choice, and a desktop socket never takes over a tool while an extension socket is signed in.
 * With no extension socket the desktop serves the room's calls. Kept identical with the local hub (unifiedFamily.ts).
 * Spec: features/mcp/unified-mcp.feature.yaml in the kaptionai repo. Fictional numbers only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

vi.mock("agents/mcp", () => ({
  McpAgent: class McpAgent {
    props: unknown;
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

vi.mock("./otp", () => ({
  validateJwt: vi.fn(async () => "15555550123"),
  deriveAccountRef: vi.fn(async () => "acct_test"),
  validateExtensionSession: vi.fn(async () => null),
  sanitizeAccountRefForLog: (ref: string) => ref,
  normalizeAndValidatePhone: (p: string) => p,
  sealState: vi.fn(async (data: unknown) => `sealed:${JSON.stringify(data)}`),
  openState: vi.fn(async () => null),
}));

import { RelayRoom, RESUME_GRACE_MS } from "./relay-room";
import { RelayMCP } from "./relay-mcp";
import { readManageFeatures } from "./manage-kaption";
import { toolsForToken } from "./api-tools";
import { UNIFIED_QUERY_LINE, toolForUnified, unifiedVisible, usesUnifiedFamily } from "./unified-family";
import { CLOUD_TOOLS } from "./tools";
import { FakeKV } from "./test-support/fake-kv";
import { clearBridgeResumeFlagCache } from "./bridge-resume-flag";

type FakeSocket = ReturnType<typeof socket>;
function socket() {
  return {
    sent: [] as string[],
    closed: null as null | { code: number; reason: string },
    attachment: { authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() } as any,
    send(data: string) { this.sent.push(data); },
    close(code: number, reason: string) { this.closed = { code, reason }; },
    serializeAttachment(value: unknown) { this.attachment = value; },
    deserializeAttachment() { return this.attachment; },
    calls() { return this.sent.map((m) => JSON.parse(m)).filter((m) => m.method); },
  };
}

function harness(env: Record<string, unknown> = {}) {
  const sockets: FakeSocket[] = [];
  const data = new Map<string, unknown>();
  const refreshed = vi.fn(async () => []);
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => { data.set(key, value); },
    setAlarm: async () => undefined,
  };
  const ctx = { getWebSockets: () => sockets, acceptWebSocket: () => undefined, storage, waitUntil: () => undefined };
  const namespace = { idFromString: (id: string) => id, get: () => ({ refreshManageVisibility: refreshed }) };
  const room = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", MCP_OBJECT: namespace, ...env } as any);
  data.set("manage-watchers", { ["a".repeat(32)]: Date.now() });
  const connect = async (features?: Record<string, boolean>) => {
    const s = socket();
    sockets.push(s);
    await room.webSocketMessage(s as any, JSON.stringify({ type: "auth", jwt: "a.b.c", ...(features ? { features } : {}) }));
    await flush();
    // A later millisecond than the previous sign-in: in the same one two sockets tie.
    await vi.advanceTimersByTimeAsync(5);
    return s;
  };
  const drop = async (s: FakeSocket) => {
    sockets.splice(sockets.indexOf(s), 1);
    await room.webSocketClose(s as any);
    await flush();
  };
  /** Sends one call and answers it from whichever socket got it; returns that socket. */
  const serve = async (method: string, params: Record<string, unknown>) => {
    const counts = sockets.map((s) => s.calls().length);
    const call = room.handleMcpRequest(method, params);
    const to = sockets.filter((s, i) => s.calls().length > counts[i]);
    expect(to.length).toBe(1);
    const sent = to[0].calls().filter((c) => c.method === method).pop();
    await room.webSocketMessage(to[0] as any, JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { ok: true } }));
    await expect(call).resolves.toEqual({ ok: true });
    return to[0];
  };
  return { room, sockets, refreshed, data, connect, drop, serve };
}

const flush = () => vi.advanceTimersByTimeAsync(1);
const DESKTOP = { desktop_mcp_native: true };

beforeEach(() => {
  vi.useFakeTimers();
  clearBridgeResumeFlagCache();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ flags: [{ name: "MCP_BRIDGE_RESUME", enabled: true }] }), { status: 200 })));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("unified-mcp.BRIDGE.3 the family module (identical to the hub's unifiedFamily.ts)", () => {
  it("only a boolean true shows it; only query with network or account uses it; query listed off is the same object", () => {
    expect(unifiedVisible([null, undefined, {}, { desktop_mcp_native: false }])).toBe(false);
    expect(unifiedVisible([{}, { desktop_mcp_native: true }])).toBe(true);
    expect(readManageFeatures({ desktop_mcp_native: "yes" })).toEqual({});
    expect(readManageFeatures({ desktop_mcp_native: true })).toEqual({ desktop_mcp_native: true });
    expect(usesUnifiedFamily("query", { entity: "messages" })).toBe(false);
    expect(usesUnifiedFamily("query", { network: "telegram" })).toBe(true);
    expect(usesUnifiedFamily("query", { account: "acct-1" })).toBe(true);
    expect(usesUnifiedFamily("send_message", { network: "telegram" })).toBe(false);
    const query = CLOUD_TOOLS.find((t) => t.name === "query")!;
    expect(toolForUnified(query, false)).toBe(query);
    const on = toolForUnified(query, true);
    expect(on.description).toBe(query.description + UNIFIED_QUERY_LINE);
    expect(on.inputSchema.safeParse({ entity: "messages", query: "hi" }).success).toBe(true);
    const send = CLOUD_TOOLS.find((t) => t.name === "send_message")!;
    expect(toolForUnified(send, true)).toBe(send);
  });
});

describe("unified-mcp.BRIDGE.5 the room routes per tool", () => {
  it("an extension-only room serves exactly as before: the newest extension socket, features its own", async () => {
    const h = harness();
    await h.connect({ manage_kaption: true });
    const newer = await h.connect({ manage_kaption: true, plans: true });
    expect(await h.serve("query", { entity: "messages", query: "hi" })).toBe(newer);
    expect(h.room.manageFeatures()).toEqual({ manage_kaption: true, plans: true });
  });

  it("extension and desktop: the family goes to the desktop, every other call to the extension even when the desktop is newer", async () => {
    const h = harness();
    const ext = await h.connect({ manage_kaption: true });
    const desk = await h.connect(DESKTOP);
    expect(await h.serve("query", { entity: "messages", query: "hi", network: "telegram" })).toBe(desk);
    expect(await h.serve("query", { entity: "messages", query: "hi", account: "acct-1" })).toBe(desk);
    expect(await h.serve("query", { entity: "messages", query: "hi" })).toBe(ext);
    expect(await h.serve("send_message", { to: "15555550101@c.us", text: "hi" })).toBe(ext);
    expect(await h.serve("manage_kaption_settings", { action: "get" })).toBe(ext);
    // The extension's families stay its own; the desktop adds only the unified family.
    expect(h.room.manageFeatures()).toEqual({ manage_kaption: true, desktop_mcp_native: true });
  });

  it("a desktop that signed in first still never takes over: a later extension serves the room's calls", async () => {
    const h = harness();
    const desk = await h.connect(DESKTOP);
    expect(await h.serve("query", { entity: "messages", query: "hi" })).toBe(desk);
    const ext = await h.connect({ manage_kaption: true });
    expect(await h.serve("query", { entity: "messages", query: "hi" })).toBe(ext);
    expect(await h.serve("query", { network: "slack" })).toBe(desk);
  });

  it("only the desktop: it serves every call and the room lists what its own features say", async () => {
    const h = harness();
    const desk = await h.connect({ desktop_mcp_native: true, query_incremental: true });
    expect(await h.serve("query", { entity: "messages", query: "hi" })).toBe(desk);
    expect(await h.serve("get_contact", { id: "15555550101@c.us" })).toBe(desk);
    expect(h.room.manageFeatures()).toEqual({ desktop_mcp_native: true, query_incremental: true });
  });

  it("the extension leaves: the desktop serves; the desktop leaves: the family is no longer listed and family calls reach the extension", async () => {
    const h = harness();
    const ext = await h.connect({ manage_kaption: true });
    const desk = await h.connect(DESKTOP);
    await h.drop(desk);
    expect(h.room.manageFeatures()).toEqual({ manage_kaption: true });
    expect(await h.serve("query", { network: "telegram" })).toBe(ext);
    const desk2 = await h.connect(DESKTOP);
    await h.drop(ext);
    expect(await h.serve("send_message", { to: "15555550101@c.us", text: "hi" })).toBe(desk2);
  });

  it("the family appearing or going re-lists (the watching sessions are told once per change)", async () => {
    const h = harness();
    await h.connect({ manage_kaption: true });
    const before = h.refreshed.mock.calls.length;
    const desk = await h.connect(DESKTOP);
    expect(h.refreshed.mock.calls.length).toBe(before + 1);
    expect(h.data.get("manage-visible")).toContain("|desktop_mcp_native");
    await h.drop(desk);
    expect(h.refreshed.mock.calls.length).toBe(before + 2);
    expect(h.data.get("manage-visible")).not.toContain("desktop_mcp_native");
  });

  it("mcp-bridge-resume.RELAY_HOLD.6 — the last socket was the desktop: its family stays listed through the grace", async () => {
    const h = harness({ MCP_BRIDGE_RESUME: "flags" });
    const desk = await h.connect(DESKTOP);
    await flush();
    await h.drop(desk);
    expect(h.room.manageFeatures()).toEqual({ desktop_mcp_native: true });
    await vi.advanceTimersByTimeAsync(RESUME_GRACE_MS);
    await h.room.alarm();
    expect(h.room.manageFeatures()).toBeNull();
  });
});

describe("unified-mcp.BRIDGE.3-4 the relay lists the family only while the account's desktop says it", () => {
  let features: Record<string, boolean> | null = null;
  const sent: Array<{ method: string; params: any }> = [];
  const fakeRoom = () => ({
    async watchManage() { return features; },
    async meteringPhone() { return "15555550123"; },
    async handleMcpRequestSettled(method: string, params: any) {
      sent.push({ method, params });
      return { ok: true, result: { ok: true } };
    },
  });

  async function session() {
    const env = {
      OAUTH_KV: new FakeKV(),
      USAGE_LEDGER_ENABLED: "off",
      MCP_APPS_CARDS: "off",
      RELAY_ROOM: { idFromName: (name: string) => name, get: () => fakeRoom() },
    };
    const ctx = { id: { toString: () => "cd".repeat(32) }, waitUntil: () => undefined };
    const agent = new RelayMCP(ctx as any, env as any);
    (agent as any).props = { accountRef: "acct_test" };
    await agent.init();
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await (agent as any).server.connect(serverT);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(clientT);
    const changed = { tools: 0 };
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed.tools++; });
    return { agent, client, changed, tools: async () => (await client.listTools()).tools };
  }

  beforeEach(() => {
    vi.useRealTimers();
    features = null;
    sent.length = 0;
  });

  it("off (no account, no key, false): every tool exactly as without the family", async () => {
    features = { manage_kaption: true };
    const base = await (await session()).tools();
    for (const value of [{ manage_kaption: true, desktop_mcp_native: false }]) {
      features = value;
      expect(await (await session()).tools()).toEqual(base);
    }
    const q = base.find((t) => t.name === "query")!;
    expect(Object.keys(q.inputSchema.properties ?? {})).not.toContain("network");
  });

  it("on: query gains optional network and account and the line, nothing else changes; the call carries them; off again re-lists", async () => {
    features = { manage_kaption: true };
    const before = await (await session()).tools();
    features = { manage_kaption: true, desktop_mcp_native: true };
    const s = await session();
    const after = await s.tools();
    // query is re-registered when the family appears (as for query_incremental), so it may move to the end of the list.
    expect(after.map((t) => t.name).sort()).toEqual(before.map((t) => t.name).sort());
    for (const t of after) if (t.name !== "query") expect(t).toEqual(before.find((x) => x.name === t.name));
    const q = after.find((t) => t.name === "query")!;
    const props: any = q.inputSchema.properties;
    expect(props.network.type).toBe("string");
    expect(props.account.type).toBe("string");
    expect(q.inputSchema.required ?? []).not.toContain("network");
    expect(q.description).toContain(UNIFIED_QUERY_LINE.trim());
    await s.client.callTool({ name: "query", arguments: { entity: "messages", query: "hi", network: "telegram" } });
    expect(sent.find((c) => c.method === "query")?.params).toMatchObject({ network: "telegram" });

    features = { manage_kaption: true };
    await s.agent.refreshManageVisibility();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.changed.tools).toBeGreaterThan(0);
    const byName = (list: typeof before) => [...list].sort((a, b) => a.name.localeCompare(b.name));
    expect(byName(await s.tools())).toEqual(byName(before));
  });

  it("API mode lists query the same way", () => {
    const off = toolsForToken({}, ["read", "write"] as any, []).find((t) => t.name === "query")!;
    const on = toolsForToken({ desktop_mcp_native: true }, ["read", "write"] as any, []).find((t) => t.name === "query")!;
    expect(Object.keys((off.inputSchema as any).properties)).not.toContain("network");
    expect(Object.keys((on.inputSchema as any).properties)).toEqual(expect.arrayContaining(["network", "account"]));
  });
});
