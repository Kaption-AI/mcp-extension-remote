/**
 * mcp-manage-send-limits.FLAG.2 — the cloud relay's get_kaption_settings / update_kaption_settings say up front that
 * the sending settings wait for the person's Confirm in Kaption, only while this account's extension said
 * features.manage_send_limits true; otherwise their descriptions are byte-for-byte today's. A change re-lists the two
 * (tools/list_changed). Kept identical with the local hub (sendLimits.ts).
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
import { SEND_LIMITS_SENTENCE, SEND_LIMITS_TOOLS, sendLimitsVisible, toolForSendLimits } from "./send-limits";
import { CLOUD_TOOLS } from "./tools";
import { FakeKV } from "./test-support/fake-kv";

let features: Record<string, boolean> | null = null;

function fakeRoom() {
  return {
    async watchManage() {
      return features;
    },
    async meteringPhone() {
      return "15555550100";
    },
    async handleMcpRequestSettled() {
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
  return { agent, changed, tool };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

/** Today's update_kaption_settings text, verbatim (kaptionai kext/scripts/mcp-manage-tools.json). */
const UPDATE_TODAY = "Changes one Kaption setting for this WhatsApp account and returns the setting as it now reads. Accepted: changes that make Kaption do less or are neutral (turn a feature off, keep less media, transcribe or dictate on this computer, change the app language, show or hide a screen). Refused, with the Kaption screen where the user can change it: anything that would share, send or cost more, settings marked read_only, and values outside the allowed values. Setting ids and allowed values come from get_kaption_settings.";
const today = (name: string) => CLOUD_TOOLS.find((t) => t.name === name)!.description;

beforeEach(() => {
  features = null;
});

describe("mcp-manage-send-limits.FLAG.2 the settings tools mention the Confirm step only for features.manage_send_limits", () => {
  it("mcp-manage-send-limits.FLAG.2 off leaves the canonical tool untouched; on appends the sentence; only a boolean true counts", () => {
    expect(today("update_kaption_settings")).toBe(UPDATE_TODAY);
    for (const name of SEND_LIMITS_TOOLS) {
      const tool = CLOUD_TOOLS.find((t) => t.name === name)!;
      expect(toolForSendLimits(tool, false)).toBe(tool);
      expect(toolForSendLimits(tool, true).description).toBe(today(name) + SEND_LIMITS_SENTENCE);
    }
    const sendMessage = CLOUD_TOOLS.find((t) => t.name === "send_message")!;
    expect(toolForSendLimits(sendMessage, true)).toBe(sendMessage);
    expect(sendLimitsVisible([null, { manage_send_limits: false }])).toBe(false);
    expect(sendLimitsVisible([{ manage_send_limits: true }])).toBe(true);
    expect(readManageFeatures({ manage_send_limits: "yes" })).toEqual({});
    expect(readManageFeatures({ manage_send_limits: true, other: true })).toEqual({ manage_send_limits: true });
  });

  it("mcp-manage-send-limits.FLAG.2 feature absent (an older extension) or false: today's text, byte for byte", async () => {
    const cases: Array<Record<string, boolean>> = [{ manage_kaption: true }, { manage_kaption: true, manage_send_limits: false }];
    for (const value of cases) {
      features = value;
      const { tool } = await session();
      expect((await tool("update_kaption_settings")).description).toBe(UPDATE_TODAY);
      expect((await tool("get_kaption_settings")).description).toBe(today("get_kaption_settings"));
    }
  });

  it("mcp-manage-send-limits.FLAG.2 true: the sentence; turning it off re-lists today's text (tools/list_changed)", async () => {
    features = { manage_kaption: true, manage_send_limits: true };
    const { tool, agent, changed } = await session();
    for (const name of SEND_LIMITS_TOOLS) expect((await tool(name)).description).toBe(today(name) + SEND_LIMITS_SENTENCE);
    expect((await tool("send_message")).description).not.toContain("pending_confirmation");

    features = { manage_kaption: true, manage_send_limits: false };
    await agent.refreshManageVisibility();
    await flush();
    expect((await tool("update_kaption_settings")).description).toBe(UPDATE_TODAY);
    expect((await tool("get_kaption_settings")).description).toBe(today("get_kaption_settings"));
    expect(changed.tools).toBeGreaterThan(0);

    features = { manage_kaption: true, manage_send_limits: true };
    await agent.refreshManageVisibility();
    await flush();
    expect((await tool("update_kaption_settings")).description).toBe(UPDATE_TODAY + SEND_LIMITS_SENTENCE);
  });
});
