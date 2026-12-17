/**
 * mcp-connection-permissions (kaptionai features/mcp/mcp-connection-permissions.feature.yaml) — the relay's side:
 * the stamp (RELAY.1), the consent page (RELAY.2-3, RELAY.8), the stored choice (RELAY.4), the double-check (RELAY.5),
 * Kaption's override (RELAY.6) and compatibility (RELAY.7). Synthetic numbers and ids only.
 */
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("./otp", () => ({
  validateJwt: vi.fn(async () => "15555550123"),
  deriveAccountRef: vi.fn(async () => "acct_test"),
  validateExtensionSession: vi.fn(async () => null),
  sanitizeAccountRefForLog: (ref: string) => ref,
  sealState: vi.fn(async (data: unknown) => `sealed:${JSON.stringify(data)}`),
  openState: vi.fn(async (token: string) => (token.startsWith("sealed:") ? JSON.parse(token.slice(7)) : null)),
}));
vi.mock("./phone-alias", () => ({
  rememberPhoneAlias: vi.fn(async () => undefined),
  aliasedRoom: vi.fn(async () => null),
  relayWithAliasSettled: vi.fn(async () => ({ lists: [{ id: "7", name: "Clientes VIP" }, { id: "bad id", name: "x" }, { id: "9", name: "Pedidos" }] })),
}));

import tools from "./connection-permissions-tools.json";
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_PERMISSIONS_V2,
  defaultPermissions,
  parseOverride,
  PERMISSION_REFUSAL_CODE,
  connectionStamp,
  consentMetadata,
  listsOf,
  overrideKey,
  parsePermissions,
  relayRefusal,
  setOverride,
  stampOf,
  tierIsBusiness,
  toolClass,
  toolCount,
} from "./connection-permissions";
import { consentLists, consentMetadataFor, consentPlanOf, consentVariant, permissionFeaturesFor, permissionsOnFor, trialDaysLeft } from "./consent-permissions";
import { RelayRoom } from "./relay-room";
import { readManageFeatures } from "./manage-kaption";
import { CLOUD_TOOLS, routeToolCall } from "./tools";
import SignIn from "../app/authorize/SignIn";
import ConsentPermissions, { consentBody, startingMasking } from "../app/authorize/ConsentPermissions";

function fakeKv(seed: Record<string, unknown> = {}) {
  const store = new Map<string, string>(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    store,
    async get(key: string, type?: string) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("mcp-connection-permissions.TOOLS.4 the vendored tool list", () => {
  it("mcp-connection-permissions.TOOLS.4 — parses and has the 54 tools of kaption-core/fixtures/mcp/connection-permissions-tools.json", () => {
    expect(toolCount()).toBe(54);
    expect(Object.keys((tools as any).tools)).toHaveLength(54);
  });

  it("mcp-connection-permissions.TOOLS.3 — every tool the relay lists (and the method it routes to) is tagged", () => {
    const untagged = CLOUD_TOOLS.map((t) => t.name).filter((name) => {
      const routed = routeToolCall(name, {});
      return !(tools as any).tools[name] && !(tools as any).tools[routed.method];
    });
    expect(untagged).toEqual([]);
  });

  it("mcp-connection-permissions.TOOLS.1-2 — a switch picks its entry by action or entity; unknown actions are untagged", () => {
    expect(toolClass("send_message", {})).toEqual({ class: "send", cap: "send" });
    expect(toolClass("manage_reminders", { action: "list" })?.class).toBe("read");
    expect(toolClass("manage_reminders", { action: "create" })?.class).toBe("organize");
    expect(toolClass("manage_reminders", { action: "explode" })).toBeNull();
    expect(toolClass("query", {})?.cap).toBe("search");
    expect(toolClass("query", { entity: "messages" })?.cap).toBe("read_messages");
    expect(toolClass("toString", {})).toBeNull();
    expect(toolClass("nope", {})).toBeNull();
  });
});

describe("mcp-connection-permissions.RELAY.5 the double-check against the stored level", () => {
  it("mcp-connection-permissions.RELAY.5 — Read only refuses organize and send; Read + organize refuses send; Full allows all", () => {
    expect(relayRefusal("read", "query", "query", {})).toBeNull();
    expect(relayRefusal("read", "manage_labels", "manage_labels", { action: "add" })).not.toBeNull();
    expect(relayRefusal("read", "send_message", "send_message", {})).not.toBeNull();
    expect(relayRefusal("organize", "manage_labels", "manage_labels", { action: "add" })).toBeNull();
    expect(relayRefusal("organize", "send_message", "send_message", {})).not.toBeNull();
    expect(relayRefusal("full", "send_message", "send_message", {})).toBeNull();
    // A routed read tool is judged as the call the extension receives.
    const routed = routeToolCall("list_reminders", {});
    expect(relayRefusal("read", "list_reminders", routed.method, routed.params as any)).toBeNull();
  });

  it("mcp-connection-permissions.RELAY.5, BOUNDARY.1 — the refusal is the boundary JSON, never naming a chat", () => {
    const text = relayRefusal("organize", "send_message", "send_message", { conversation_id: "15555550101@c.us", message: "hi" })!;
    const body = JSON.parse(text);
    expect(body.stopped).toBe("send_message");
    expect(body.why).toMatch(/^The owner of this WhatsApp number limited this assistant in Kaption: /);
    expect(body.can_do_instead).toEqual(expect.any(Array));
    expect(text).not.toContain("15555550101");
    expect(PERMISSION_REFUSAL_CODE).toBe(-32004);
  });

  it("mcp-connection-permissions.RELAY.5, TOOLS.2 — untagged tools are refused only when a level is stored", () => {
    expect(relayRefusal(undefined, "made_up", "made_up", {})).toBeNull();
    expect(relayRefusal("full", "made_up", "made_up", {})).not.toBeNull();
  });
});

describe("mcp-connection-permissions.RELAY.1, RELAY.4, RELAY.6 the stamp", () => {
  it("mcp-connection-permissions.RELAY.1 — the grant id alone when the grant holds no choice (RELAY.7: as today otherwise)", () => {
    expect(stampOf("g1", { label: "WhatsApp x", lifetime: "inactive-90d" }, null)).toEqual({ id: "g1" });
  });

  it("mcp-connection-permissions.RELAY.1 — level, masking, Lists and hidden Lists from the grant's metadata", () => {
    expect(stampOf("g1", { permissions: { level: "read", masking: true, lists: ["7"] }, hideLists: ["3"] }, null)).toEqual({
      id: "g1", level: "read", masking: true, lists: ["7"], hideLists: ["3"],
    });
    // A malformed stored level counts as no choice.
    expect(stampOf("g1", { permissions: { level: "admin" } }, null)).toEqual({ id: "g1" });
  });

  it("mcp-connection-permissions.RELAY.6 — Kaption's override wins; cleared drops the grant's own choice", () => {
    const meta = { permissions: { level: "read", masking: true } };
    expect(stampOf("g1", meta, { level: "full", masking: false })).toEqual({ id: "g1", level: "full", masking: false });
    expect(stampOf("g1", meta, { cleared: true })).toEqual({ id: "g1" });
  });

  it("mcp-connection-permissions.RELAY.1, RELAY.6 — read from the grant record and the override in KV", async () => {
    const kv = fakeKv({ "grant:acct_test:g1": { clientId: "c", metadata: { permissions: { level: "organize", masking: true } } } });
    expect(await connectionStamp(kv as any, "acct_test", "g1")).toEqual({ id: "g1", level: "organize", masking: true });
    await setOverride(kv as any, "acct_test", "g1", { level: "full", masking: true });
    expect(kv.store.has(overrideKey("acct_test", "g1"))).toBe(true);
    expect((await connectionStamp(kv as any, "acct_test", "g1")).level).toBe("full");
    await setOverride(kv as any, "acct_test", "g1", { cleared: true });
    expect(await connectionStamp(kv as any, "acct_test", "g1")).toEqual({ id: "g1" });
  });

  it("mcp-connection-permissions.RELAY.1, RELAY.7 — the room sends kaption.connection beside the params; internal calls carry nothing new", async () => {
    const ext = {
      sent: [] as string[],
      attachment: { authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 } as unknown,
      send(data: string) { this.sent.push(data); },
      close() {},
      serializeAttachment(v: unknown) { this.attachment = v; },
      deserializeAttachment() { return this.attachment; },
    };
    const ctx = { getWebSockets: () => [ext], acceptWebSocket: () => undefined };
    const r = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y" } as any);
    void r.handleMcpRequest("send_message", { conversation_id: "15555550101@c.us", message: "hi" }, { connection: { id: "g1", level: "organize", masking: true } });
    void r.handleMcpRequest("query", { entity: "messages" }, { metered: true, connection: { id: "g2" } });
    void r.handleMcpRequest("query", { entity: "messages" });
    const sent = ext.sent.map((m) => JSON.parse(m));
    expect(sent[0]).toMatchObject({ method: "send_message", kaption: { connection: { id: "g1", level: "organize", masking: true } } });
    expect(sent[0].params).not.toHaveProperty("kaption");
    expect(sent[1].kaption).toEqual({ metered: true, connection: { id: "g2" } });
    expect(sent[2]).not.toHaveProperty("kaption");
  });
});

describe("mcp-connection-permissions.RELAY.2-3, RELAY.8 the consent page", () => {
  it("mcp-connection-permissions.PLAN.1 — Business and Business Agent are Business; the plan answer's trial says when it ends", () => {
    expect(tierIsBusiness("business")).toBe(true);
    expect(tierIsBusiness("business_agent")).toBe(true);
    expect(tierIsBusiness("pro")).toBe(false);
    expect(tierIsBusiness(null)).toBeNull();
    const now = Date.UTC(2026, 11, 11);
    const trial = consentPlanOf({ tier: "business", trial_until: "2026-12-16T00:00:00Z" });
    expect(consentVariant(trial, now)).toBe("trial");
    expect(trialDaysLeft(trial, now)).toBe(5);
    expect(consentVariant(consentPlanOf({ tier: "business" }), now)).toBe("business");
    expect(consentVariant(consentPlanOf({ tier: "pro", trial_used: true }), now)).toBe("free");
    expect(consentPlanOf({ tier: "pro", trial_used: true }).trialUsed).toBe(true);
    expect(consentVariant(consentPlanOf(null), now)).toBe("unknown");
  });

  it("mcp-connection-permissions.RELAY.2-3 — Business stores the level choice, Free and Pro the hidden Lists, an unknown plan nothing", () => {
    expect(consentMetadata(true, { permissions: { level: "read", masking: true, lists: ["7"] } })).toEqual({ permissions: { level: "read", masking: true, lists: ["7"] } });
    expect(consentMetadata(true, { hideLists: ["7"] })).toEqual({});
    expect(consentMetadata(false, { permissions: { level: "read", masking: true }, hideLists: ["7", "7", "bad id"] })).toEqual({ hideLists: ["7"] });
    expect(consentMetadata(null, { permissions: { level: "read", masking: true } })).toEqual({});
  });

  it("mcp-connection-permissions.RULE.6 — the collapsed Business row still sends the recommended choice", () => {
    expect(DEFAULT_PERMISSIONS).toEqual({ level: "organize", masking: true });
    expect(consentBody("business", "organize", true, false, [], [])).toEqual({ permissions: { level: "organize", masking: true } });
    expect(consentBody("free", "organize", true, false, [], ["7"])).toEqual({ hideLists: ["7"] });
    expect(parsePermissions({ level: "organize" })).toEqual({ level: "organize", masking: true });
  });

  it("mcp-connection-permissions.FLAG.1 — nothing is stored unless the account's extension has the feature on", async () => {
    const roomWith = (features: unknown) => ({ get: () => ({ manageFeatures: async () => features }), idFromName: (n: string) => n });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tier: "business" }), { status: 200 }));
    const env = (features: unknown) => ({ RELAY_ROOM: roomWith(features), OAUTH_KV: fakeKv(), INTERNAL_API_BASE_URL: "https://api.test", INTERNAL_API_KEY: "k" }) as any;
    const body = { permissions: { level: "read", masking: true } };
    expect(await consentMetadataFor(env({}), "15555550123", "acct_test", body, fetchImpl as any)).toEqual({});
    expect(await consentMetadataFor(env(null), "15555550123", "acct_test", body, fetchImpl as any)).toEqual({});
    expect(await consentMetadataFor(env({ connection_permissions: true }), "15555550123", "acct_test", body, fetchImpl as any)).toEqual({ permissions: { level: "read", masking: true } });
    expect(await permissionsOnFor(env({ connection_permissions: true }), "acct_test")).toBe(true);
    expect(readManageFeatures({ connection_permissions: true, other: 1 })).toEqual({ connection_permissions: true });
  });

  it("mcp-connection-permissions.RELAY.2 — the account's Lists come from its extension, read defensively", async () => {
    expect(await consentLists({} as any, "acct_test")).toEqual([{ id: "7", name: "Clientes VIP" }, { id: "9", name: "Pedidos" }]);
    expect(listsOf(null)).toEqual([]);
  });

  const page = (consent: unknown, rememberedFor: string | null = "+55 •• •••••-0142") =>
    renderToStaticMarkup(createElement(SignIn, { oauthReqInfo: "signed", rememberedFor, appName: "Claude", destination: "claude.ai", consent } as any));
  const lists = [{ id: "7", name: "Clientes VIP" }];

  it("mcp-connection-permissions.RELAY.2 — Business: a collapsed Permissions row and Allow with these permissions", () => {
    const html = page({ variant: "business", lists, trialDays: null, trialEnds: null, trialUsed: false });
    expect(html).toContain('data-testid="consent-permissions-collapsed"');
    expect(html).toContain("Read + organize · IDs hidden");
    expect(html).toContain("Allow with these permissions");
    // One short row: no level explanations, no "optional" or "change later" paragraphs until "Change" is clicked.
    expect(html).toContain(">Change<");
    expect(html).not.toContain("Never sends");
    expect(html).not.toContain("Change later");
  });

  it("mcp-connection-permissions.RELAY.8 — trial: the days left in the badge, no paragraph", () => {
    const html = page({ variant: "trial", lists, trialDays: 5, trialEnds: "16 Dec", trialUsed: false });
    expect(html).toContain("Trial · 5 days left");
    expect(html).toContain('data-testid="consent-permissions-collapsed"');
    expect(html).not.toContain("keep Business");
  });

  it("mcp-connection-permissions.RELAY.3 — Free and Pro: a Hide chats row (Choose opens the Lists) and the trial offer; Connect stays Connect", () => {
    const html = page({ variant: "free", lists, trialDays: null, trialEnds: null, trialUsed: false });
    expect(html).toContain('data-testid="consent-permissions-free"');
    // Collapsed: "Hide chats from assistants" with Choose; the Lists open on click.
    expect(html).toContain("Hide chats from assistants");
    expect(html).toContain('data-testid="consent-hide-choose"');
    expect(html).not.toContain("Clientes VIP");
    expect(html).not.toContain("same access as your other assistants");
    expect(html).toContain("Try free for 7 days");
    expect(html).toContain('target="_blank"');
    expect(html).not.toContain("Allow with these permissions");
    expect(page({ variant: "free", lists, trialDays: null, trialEnds: null, trialUsed: true })).toContain("See Business plans");
  });

  it("mcp-connection-permissions.RELAY.7 — no consent (feature off, unknown plan or no remembered account): today's page", () => {
    const html = page(null);
    expect(html).not.toContain("consent-permissions");
    expect(page({ variant: "business", lists, trialDays: null, trialEnds: null, trialUsed: false }, null)).not.toContain("consent-permissions");
  });
});

describe("mcp-connection-permissions.V2.4 masking off by default (MCP_PERMISSIONS_V2)", () => {
  const roomWith = (features: unknown) => ({ get: () => ({ manageFeatures: async () => features }), idFromName: (n: string) => n });
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tier: "business" }), { status: 200 }));
  const env = (features: unknown) => ({ RELAY_ROOM: roomWith(features), OAUTH_KV: fakeKv(), INTERNAL_API_BASE_URL: "https://api.test", INTERNAL_API_KEY: "k" }) as any;
  const lists = [{ id: "7", name: "Clientes VIP" }];
  const page = (consent: unknown) =>
    renderToStaticMarkup(createElement(SignIn, { oauthReqInfo: "signed", rememberedFor: "+55 •• •••••-0142", appName: "Claude", destination: "claude.ai", consent } as any));

  it("mcp-connection-permissions.V2.4 — the starting choice: masking on with v2 off (unchanged), off with v2 on", () => {
    expect(DEFAULT_PERMISSIONS).toEqual({ level: "organize", masking: true });
    expect(DEFAULT_PERMISSIONS_V2).toEqual({ level: "organize", masking: false });
    expect(defaultPermissions()).toBe(DEFAULT_PERMISSIONS);
    expect(defaultPermissions(false)).toBe(DEFAULT_PERMISSIONS);
    expect(defaultPermissions(true)).toBe(DEFAULT_PERMISSIONS_V2);
  });

  it("mcp-connection-permissions.V2.4-2 — a missing masking reads as off with v2, as on without; an explicit one is kept either way", () => {
    expect(parsePermissions({ level: "organize" })).toEqual({ level: "organize", masking: true });
    expect(parsePermissions({ level: "organize" }, false)).toEqual({ level: "organize", masking: true });
    expect(parsePermissions({ level: "organize" }, true)).toEqual({ level: "organize", masking: false });
    expect(parsePermissions({ level: "read", masking: "yes" }, true)).toEqual({ level: "read", masking: false });
    expect(parsePermissions({ level: "read", masking: "yes" }, false)).toEqual({ level: "read", masking: true });
    expect(parsePermissions({ level: "read", masking: true }, true)).toEqual({ level: "read", masking: true });
    expect(parsePermissions({ level: "read", masking: false }, false)).toEqual({ level: "read", masking: false });
    expect(parsePermissions({ level: "admin" }, true)).toBeNull();
    expect(parseOverride({ level: "full" }, true)).toEqual({ level: "full", masking: false });
    expect(parseOverride({ cleared: true }, true)).toEqual({ cleared: true });
  });

  it("mcp-connection-permissions.V2.4-2 — consentMetadata stores masking off for a choice posted without it, only with v2", () => {
    const body = { permissions: { level: "read" } };
    expect(consentMetadata(true, body)).toEqual({ permissions: { level: "read", masking: true } });
    expect(consentMetadata(true, body, true)).toEqual({ permissions: { level: "read", masking: false } });
    expect(consentMetadata(true, { permissions: { level: "read", masking: true } }, true)).toEqual({ permissions: { level: "read", masking: true } });
    expect(consentMetadata(false, { hideLists: ["7"] }, true)).toEqual({ hideLists: ["7"] });
    expect(consentMetadata(null, body, true)).toEqual({});
  });

  it("mcp-connection-permissions.V2.4-2 — stampOf and connectionStamp read a stored choice without masking as off only with v2", async () => {
    const meta = { permissions: { level: "organize" } };
    expect(stampOf("g1", meta, null)).toEqual({ id: "g1", level: "organize", masking: true });
    expect(stampOf("g1", meta, null, true)).toEqual({ id: "g1", level: "organize", masking: false });
    expect(stampOf("g1", { permissions: { level: "read", masking: true } }, null, true)).toEqual({ id: "g1", level: "read", masking: true });
    const kv = fakeKv({ "grant:acct_test:g1": { metadata: meta } });
    expect(await connectionStamp(kv as any, "acct_test", "g1")).toEqual({ id: "g1", level: "organize", masking: true });
    expect(await connectionStamp(kv as any, "acct_test", "g1", true)).toEqual({ id: "g1", level: "organize", masking: false });
    await setOverride(kv as any, "acct_test", "g1", { level: "full", masking: true });
    expect(await connectionStamp(kv as any, "acct_test", "g1", true)).toEqual({ id: "g1", level: "full", masking: true });
  });

  it("mcp-connection-permissions.V2.4 — v2 is the extension's features.permissions_v2, and only counts with connection_permissions on", async () => {
    expect(await permissionFeaturesFor(env(null), "acct_test")).toEqual({ on: false, v2: false });
    expect(await permissionFeaturesFor(env({ permissions_v2: true }), "acct_test")).toEqual({ on: false, v2: false });
    expect(await permissionFeaturesFor(env({ connection_permissions: true }), "acct_test")).toEqual({ on: true, v2: false });
    expect(await permissionFeaturesFor(env({ connection_permissions: true, permissions_v2: false }), "acct_test")).toEqual({ on: true, v2: false });
    expect(await permissionFeaturesFor(env({ connection_permissions: true, permissions_v2: true }), "acct_test")).toEqual({ on: true, v2: true });
    expect(await permissionsOnFor(env({ connection_permissions: true, permissions_v2: true }), "acct_test")).toBe(true);
    expect(readManageFeatures({ connection_permissions: true, permissions_v2: true, other: 1 })).toEqual({ connection_permissions: true, permissions_v2: true });
    expect(readManageFeatures({ permissions_v2: "yes" })).toEqual({});
  });

  it("mcp-connection-permissions.V2.4-2 — consentMetadataFor stores masking off for a choice without it only when the extension reports v2", async () => {
    const body = { permissions: { level: "read" } };
    expect(await consentMetadataFor(env({ connection_permissions: true }), "15555550123", "acct_test", body, fetchImpl as any)).toEqual({ permissions: { level: "read", masking: true } });
    expect(await consentMetadataFor(env({ connection_permissions: true, permissions_v2: true }), "15555550123", "acct_test", body, fetchImpl as any)).toEqual({ permissions: { level: "read", masking: false } });
    expect(await consentMetadataFor(env({ permissions_v2: true }), "15555550123", "acct_test", body, fetchImpl as any)).toEqual({});
  });

  it("mcp-connection-permissions.V2.4-1 — the consent page starts with masking off with v2: the collapsed summary has no IDs hidden", () => {
    expect(startingMasking()).toBe(true);
    expect(startingMasking(false)).toBe(true);
    expect(startingMasking(true)).toBe(false);
    const off = page({ variant: "business", lists, trialDays: null, trialEnds: null, trialUsed: false });
    expect(off).toContain("Read + organize · IDs hidden");
    const on = page({ variant: "business", lists, trialDays: null, trialEnds: null, trialUsed: false, permissionsV2: true });
    expect(on).toContain('data-testid="consent-permissions-collapsed"');
    expect(on).toContain(">Read + organize<");
    expect(on).not.toContain("IDs hidden");
    expect(page({ variant: "trial", lists, trialDays: 5, trialEnds: "16 Dec", trialUsed: false, permissionsV2: true })).not.toContain("IDs hidden");
  });

  it("mcp-connection-permissions.V2.4-1 — the collapsed row's starting body sends masking off with v2 (on without)", () => {
    expect(consentBody("business", "organize", startingMasking(true), false, [], [])).toEqual({ permissions: { level: "organize", masking: false } });
    expect(consentBody("business", "organize", startingMasking(false), false, [], [])).toEqual({ permissions: { level: "organize", masking: true } });
    // The component itself: rendered with v2 its masking switch starts unchecked (opened state is client-only, so the
    // collapsed summary is the server-rendered proof); without v2 the summary keeps IDs hidden.
    const html = (v2: boolean) =>
      renderToStaticMarkup(createElement(ConsentPermissions, { variant: "business", lists, trialDays: null, trialUsed: false, permissionsV2: v2, onChange: () => undefined }));
    expect(html(true)).not.toContain("IDs hidden");
    expect(html(false)).toContain("IDs hidden");
  });
});
