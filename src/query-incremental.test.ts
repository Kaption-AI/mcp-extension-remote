/**
 * mcp-query-incremental.LIST.1-3, CREDITS.1 — the cloud relay lists query's ids, the next_after wording and the
 * incremental-sync recipe only while this account's extension said features.query_incremental true; a change re-lists
 * query (tools/list_changed). A multi-chat read is one call: one credit. Kept identical with the local hub
 * (queryIncremental.ts). Spec: kext/features/mcp/mcp-query-incremental.feature.yaml in the kaptionai repo.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  validateJwt: vi.fn(async () => "15555550100"),
  deriveAccountRef: vi.fn(async () => "acct_test"),
  validateExtensionSession: vi.fn(async () => null),
  sanitizeAccountRefForLog: (ref: string) => ref,
  normalizeAndValidatePhone: (p: string) => p,
}));

import { RelayMCP } from "./relay-mcp";
import { readManageFeatures } from "./manage-kaption";
import {
  QUERY_AFTER_BEFORE,
  QUERY_AFTER_INCREMENTAL,
  QUERY_INCREMENTAL_BLOCK,
  queryForListing,
  clearQueryIncrementalFlagCache,
  queryIncrementalOnForPhone,
  queryIncrementalVisible,
} from "./query-incremental";
import { creditsOf } from "./credits";
import { usageKind } from "./usage";
import { CLOUD_TOOLS } from "./tools";
import { FakeKV } from "./test-support/fake-kv";

let features: Record<string, boolean> | null = null;
const sent: Array<{ method: string; params: any }> = [];

function fakeRoom() {
  return {
    async watchManage() {
      return features;
    },
    async meteringPhone() {
      return "15555550100";
    },
    async handleMcpRequestSettled(method: string, params: any) {
      sent.push({ method, params });
      return { ok: true, result: { ok: true } };
    },
  };
}

async function session(extra: Record<string, unknown> = { MCP_QUERY_INCREMENTAL: "off" }) {
  const env = {
    ...extra,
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
  const tool = async (name: string) => (await client.listTools()).tools.find((t) => t.name === name)!;
  return { agent, client, changed, tool };
}

const props = (tool: any) => Object.keys(tool.inputSchema.properties ?? {});
const flush = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  features = null;
  sent.length = 0;
});

const query = CLOUD_TOOLS.find((t) => t.name === "query")!;

describe("mcp-query-incremental.LIST.1 query follows the account's features.query_incremental", () => {
  it("mcp-query-incremental.LIST.1 the canonical query carries ids, the cursor wording and the recipe; hidden it is as before", () => {
    const shape = (query.inputSchema as any).shape;
    expect(Object.keys(shape)).toContain("ids");
    expect(shape.after.description).toBe(QUERY_AFTER_INCREMENTAL);
    expect(query.description).toContain(QUERY_INCREMENTAL_BLOCK);
    const hidden = queryForListing(query, false);
    const hiddenShape = (hidden.inputSchema as any).shape;
    expect(Object.keys(hiddenShape)).toEqual(Object.keys(shape).filter((k) => k !== "ids"));
    expect(hiddenShape.after.description).toBe(QUERY_AFTER_BEFORE);
    expect(hidden.description).not.toContain("next_after");
    expect(hidden.description).toContain('  entity="messages" is a global text search across conversations.\n\nAudio transcriptions:');
    expect(queryForListing(query, true)).toBe(query);
    expect(queryIncrementalVisible([null, { query_incremental: false }])).toBe(false);
    expect(readManageFeatures({ query_incremental: true, other: true })).toEqual({ query_incremental: true });
  });

  it("mcp-query-incremental.LIST.3 the canonical schema takes 1-100 chat ids and a next_after cursor in after", () => {
    const ids = Array.from({ length: 100 }, (_, i) => `1555000${i}@c.us`);
    expect(query.inputSchema.safeParse({ entity: "messages", ids, after: "1765011600|false_1@c.us_ABC" }).success).toBe(true);
    expect(query.inputSchema.safeParse({ entity: "messages", ids: [...ids, "x@c.us"] }).success).toBe(false);
    expect(query.inputSchema.safeParse({ entity: "messages", ids: [] }).success).toBe(false);
  });

  it("mcp-query-incremental.LIST.1 no features (an older extension) or query_incremental false: not listed", async () => {
    for (const value of [null, { local_send: true, query_incremental: false }]) {
      features = value as any;
      const { tool } = await session();
      expect(props(await tool("query"))).not.toContain("ids");
      expect((await tool("query")).description).not.toContain("next_after");
    }
  });

  it("mcp-query-incremental.LIST.1-2 query_incremental true: listed and forwarded; turning it off re-lists without it (tools/list_changed)", async () => {
    features = { query_incremental: true };
    const { tool, client, agent, changed } = await session();
    expect(props(await tool("query"))).toEqual(expect.arrayContaining(["entity", "after", "ids"]));
    expect((await tool("query")).description).toContain("next_after");
    const ids = ["15555550123@c.us", "120363000000000001@g.us"];
    await client.callTool({ name: "query", arguments: { entity: "messages", ids, after: "2026-12-06T09:00:00Z", limit: 1000 } });
    expect(sent.find((s) => s.method === "query")?.params).toMatchObject({ entity: "messages", ids, after: "2026-12-06T09:00:00Z" });

    features = { query_incremental: false };
    await agent.refreshManageVisibility();
    await flush();
    expect(props(await tool("query"))).not.toContain("ids");
    expect(changed.tools).toBeGreaterThan(0);
  });

  it("mcp-query-incremental.CREDITS.1 a multi-chat read (entity messages with ids) is one read: 1 credit, whatever the chats", () => {
    const ids = Array.from({ length: 46 }, (_, i) => `1555000${i}@c.us`);
    expect(creditsOf("query", usageKind("query", { entity: "messages", ids, after: "2026-12-06T09:00:00Z" }))).toBe(1);
    expect(creditsOf("query", usageKind("query", { entity: "conversations", ids, after: "2026-12-06T09:00:00Z" }))).toBe(1);
  });
});

describe("mcp-query-incremental.LIST.4 a Kaption that said false (stale flags at connect): the flags worker decides", () => {
  const flagsAnswer = (on: boolean) => ({ flags: [{ name: "MCP_QUERY_INCREMENTAL", remoteEnabled: on }] });

  it("mcp-query-incremental.LIST.4 said false + MCP_QUERY_INCREMENTAL on for its phone: ids and the recipe listed", async () => {
    clearQueryIncrementalFlagCache();
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(String(url)); return new Response(JSON.stringify(flagsAnswer(true))); }));
    try {
      features = { local_send: true, query_incremental: false };
      const { tool } = await session({ FLAGS_URL: "https://flags.test" });
      expect(props(await tool("query"))).toContain("ids");
      expect((await tool("query")).description).toContain("next_after");
      expect(asked).toEqual(["https://flags.test/active?app=KAPTION&version=99.0.0&phone=15555550100"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mcp-query-incremental.LIST.4 flag off, the key missing (a Kaption without the reads) or MCP_QUERY_INCREMENTAL=off: not listed", async () => {
    for (const [value, on, extra] of [
      [{ local_send: true, query_incremental: false }, false, {}],
      [{ local_send: true }, true, {}],
      [{ local_send: true, query_incremental: false }, true, { MCP_QUERY_INCREMENTAL: "off" }],
    ] as const) {
      clearQueryIncrementalFlagCache();
      const asked: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(String(url)); return new Response(JSON.stringify(flagsAnswer(on))); }));
      try {
        features = value as any;
        const { tool } = await session({ FLAGS_URL: "https://flags.test", ...extra });
        expect(props(await tool("query"))).not.toContain("ids");
        if (!("query_incremental" in value) || "MCP_QUERY_INCREMENTAL" in extra) expect(asked).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("mcp-query-incremental.LIST.4 answers are cached 5 minutes; a failure keeps the last answer", async () => {
    clearQueryIncrementalFlagCache();
    let answer: boolean | "down" = true;
    let calls = 0;
    const f = (async () => { calls++; if (answer === "down") throw new Error("down"); return new Response(JSON.stringify(flagsAnswer(answer))); }) as any;
    expect(await queryIncrementalOnForPhone({}, "+31 6 47", f, 0)).toBe(true);
    answer = false;
    expect(await queryIncrementalOnForPhone({}, "31647", f, 1000)).toBe(true);
    expect(calls).toBe(1);
    expect(await queryIncrementalOnForPhone({}, "31647", f, 5 * 60_000 + 1)).toBe(false);
    answer = "down";
    expect(await queryIncrementalOnForPhone({}, "31647", f, 11 * 60_000)).toBe(false);
    expect(await queryIncrementalOnForPhone({}, "", f, 0)).toBe(false);
  });
});
