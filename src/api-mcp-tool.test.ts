/**
 * api-mode.LINK.1, api-mode.LINK.4, api-mode.FLAG.3, api-mode.DOCS.1 (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — on the relay's MCP:
 * create_api_app_link is listed only for accounts API mode is on for and makes a link bound to the calling account;
 * kaption_help lists and answers the "api" guide for those accounts only.
 */
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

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
}));

import { RelayMCP } from "./relay-mcp";
import { API_GUIDE_TEXT } from "./api-help";
import { fakeApiKeysNamespace } from "./test-support/fake-api-keys";
import { FakeKV } from "./test-support/fake-kv";
import { newKey } from "./test-support/api-signer";

function room() {
  return {
    async watchManage() {
      return { manage_kaption: true };
    },
    async handleMcpRequestSettled(method: string, params: any) {
      if (method === "kaption_help" && params.action === "list") {
        return { ok: true, result: { topics: [{ id: "pricing", title: "Plans and prices", summary: "What each plan costs" }], count: 1 } };
      }
      return { ok: true, result: { ok: true } };
    },
  };
}

async function session(phones: string) {
  const apiKeys = fakeApiKeysNamespace();
  const env = {
    OAUTH_KV: new FakeKV(),
    USAGE_LEDGER_ENABLED: "off",
    RELAY_ROOM: { idFromName: (name: string) => name, get: () => room() },
    API_MODE_PHONES: phones,
    API_KEYS: apiKeys,
    PHONE_REF_SECRET: "x",
  };
  const ctx = { id: { toString: () => "ab".repeat(32) }, waitUntil: () => undefined };
  const agent = new RelayMCP(ctx as any, env as any);
  (agent as any).props = { accountRef: "acct_test" };
  await agent.init();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await (agent as any).server.connect(serverT);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(clientT);
  return { client, apiKeys };
}

describe("api-mode on the relay's MCP", () => {
  it("api-mode.FLAG.3, api-mode.LINK.1 — create_api_app_link is listed only while API mode is on for the account", async () => {
    const off = await session("");
    expect((await off.client.listTools()).tools.map((t) => t.name)).not.toContain("create_api_app_link");
    const on = await session("15555550123");
    expect((await on.client.listTools()).tools.map((t) => t.name)).toContain("create_api_app_link");
  });

  it("api-mode.LINK.1, api-mode.LINK.4 — the tool answers a link and match code (never a secret) bound to the calling account", async () => {
    const { client, apiKeys } = await session("15555550123");
    const key = await newKey();
    const res: any = await client.callTool({ name: "create_api_app_link", arguments: { name: "Sales dashboard", scopes: ["read"], public_key: key.publicJwk } });
    expect(res.isError).toBeFalsy();
    const link = res.structuredContent.result;
    expect(link.approve_url).toBe(`https://mcp.kaptionai.com/api/approve/${link.request_id}`);
    expect(link.match_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(JSON.stringify(res)).not.toMatch(/kak_|kat_|"d":/);
    const stored = await apiKeys.object(`apireq:${link.request_id}`).readRequest();
    expect(stored).toMatchObject({ status: "pending", request: { boundAccount: "acct_test", origin: "mcp", name: "Sales dashboard" } });
  });

  it("api-mode.LINK.1 — a private key passed as public_key is refused", async () => {
    const { client } = await session("15555550123");
    const key = await newKey();
    const priv = await crypto.subtle.exportKey("jwk", key.privateKey);
    const res: any = await client.callTool({ name: "create_api_app_link", arguments: { name: "x", public_key: priv } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/private key/);
  });

  it("api-mode.DOCS.1 — kaption_help lists and reads the api guide only while API mode is on", async () => {
    const on = await session("15555550123");
    const list: any = await on.client.callTool({ name: "kaption_help", arguments: { action: "list" } });
    expect(list.content[0].text).toContain('"id": "api"');
    const read: any = await on.client.callTool({ name: "kaption_help", arguments: { action: "read", topic: "api" } });
    expect(read.structuredContent.result.text).toBe(API_GUIDE_TEXT);
    const off = await session("");
    const offList: any = await off.client.callTool({ name: "kaption_help", arguments: { action: "list" } });
    expect(offList.content[0].text).not.toContain('"id": "api"');
  });

  it("api-mode.DOCS.3 — the guide carries the safety rules and no internal names", () => {
    expect(API_GUIDE_TEXT).toMatch(/Never put a private key, client secret or access token in a chat, a URL, a commit or a log/);
    expect(API_GUIDE_TEXT).toMatch(/401 answer means "mint a new token"/);
    expect(API_GUIDE_TEXT).not.toMatch(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b|owner-only/);
  });
});
