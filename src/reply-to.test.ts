/**
 * mcp-reply-to.LIST.1-2 — the cloud relay lists send_message's / manage_scheduled_messages' reply_to (and
 * send_message's sentence about replying) only while this account's extension said features.reply_to true; a change
 * re-lists the two (tools/list_changed), with or without the cards on. Kept identical with the local hub (replyTo.ts).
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
import { REPLY_TO_SENTENCE, REPLY_TO_TOOLS, replyToVisible, toolForListing } from "./reply-to";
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
  const tool = async (name: string) => (await client.listTools()).tools.find((t) => t.name === name)!;
  return { agent, client, changed, tool };
}

const props = (tool: any) => Object.keys(tool.inputSchema.properties ?? {});
const flush = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  features = null;
  sent.length = 0;
});

describe("mcp-reply-to.LIST.1 reply_to follows the account's features.reply_to", () => {
  it("mcp-reply-to.LIST.1 the canonical tools carry reply_to; listing without it drops the parameter and the sentence", () => {
    for (const name of REPLY_TO_TOOLS) {
      const tool = CLOUD_TOOLS.find((t) => t.name === name)!;
      expect(Object.keys((tool.inputSchema as any).shape)).toContain("reply_to");
      const hidden = toolForListing(tool, false);
      expect(Object.keys((hidden.inputSchema as any).shape)).not.toContain("reply_to");
      expect(hidden.description).not.toContain("reply_to");
    }
    expect(CLOUD_TOOLS.find((t) => t.name === "send_message")!.description.endsWith(REPLY_TO_SENTENCE)).toBe(true);
    expect(replyToVisible([null, { reply_to: false }])).toBe(false);
    expect(readManageFeatures({ reply_to: true, other: true })).toEqual({ reply_to: true });
  });

  it("mcp-reply-to.LIST.1 no features (an older extension) or reply_to false: not listed", async () => {
    for (const value of [null, { local_send: true, reply_to: false }]) {
      features = value as any;
      const { tool } = await session();
      expect(props(await tool("send_message"))).not.toContain("reply_to");
      expect((await tool("send_message")).description).not.toContain("reply_to");
      expect(props(await tool("manage_scheduled_messages"))).not.toContain("reply_to");
    }
  });

  it("mcp-reply-to.LIST.1-2 reply_to true: listed and forwarded; turning it off re-lists without it (tools/list_changed)", async () => {
    features = { reply_to: true };
    const { tool, client, agent, changed } = await session();
    expect(props(await tool("send_message"))).toEqual(expect.arrayContaining(["conversation_id", "message", "reply_to"]));
    expect((await tool("send_message")).description).toContain("reply_to");
    expect(props(await tool("manage_scheduled_messages"))).toContain("reply_to");
    const quoted = "false_15555550123@c.us_3EB0QUOTE001";
    await client.callTool({ name: "send_message", arguments: { conversation_id: "15555550123@c.us", message: "Sure", reply_to: quoted } });
    expect(sent.find((s) => s.method === "send_message")?.params).toMatchObject({ reply_to: quoted });

    features = { reply_to: false };
    await agent.refreshManageVisibility();
    await flush();
    expect(props(await tool("send_message"))).not.toContain("reply_to");
    expect(changed.tools).toBeGreaterThan(0);
  });
});
