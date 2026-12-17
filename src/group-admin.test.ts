/**
 * mcp-group-admin (kaptionai features/mcp/mcp-group-admin.feature.yaml) — comprehensive tests for:
 * - BUSINESS.1-3: server-side Business plan gating (BUSINESS / BUSINESS_AGENT / internal vs Free/Basic/Lite/Pro/Lifetime/unknown)
 * - LIMITS.1-6: Off / Safe / Balanced / Custom (hard-ceiling clamped), rolling 24h caps, create min-gap, per-group caps,
 *   add_members <= 5/call, idempotent eventId recording, and 24-hour WhatsApp rate-limit circuit breaker
 * - FLAG.1-4, TOOLS.1-5, CONFIRM.4: ManageFeatures.group_admin visibility, manage_groups & manage_communities schemas,
 *   connection-permissions-tools.json enforcement
 * - LEDGER.1: credit classes (read vs change vs send) and usageKind
 * - HTTP endpoints (/ext/usage/group-admin/*) + JID SHA-256 hashing + RelayMCP end-to-end enforcement
 */
import { SignJWT } from "jose";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("agents/mcp", () => ({
  McpAgent: class McpAgent {
    static serveSSE() { return { fetch: async () => new Response("sse") }; }
    static serve() { return { fetch: async () => new Response("mcp") }; }
    props: unknown;
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("./relay-room", () => ({ RelayRoom: class RelayRoom {} }));
vi.mock("./deployment-chain", () => ({ DeploymentChainDO: class DeploymentChainDO {} }));

import {
  DEFAULT_GROUP_ADMIN_LIMITS,
  GROUP_ADMIN_BUSINESS_MESSAGE,
  GROUP_ADMIN_UPGRADE_URL,
  GroupAdminStore,
  MIN_CIRCUIT_BREAKER_MS,
  ROLLING_WINDOW_MS,
  hashTargetId,
  isBusinessPlanTier,
  isGroupAdminAction,
  isGroupAdminDestructiveAction,
  isGroupAdminReadAction,
  isRateLimitErrorText,
} from "./group-admin";
import { RelayMCP } from "./relay-mcp";
import { createFetchHandler } from "./index";
import { deriveAccountRef } from "./otp";
import { UsageLedger, type SqlLike } from "./usage-ledger";
import { readManageFeatures, visibleManageTools } from "./manage-kaption";
import { TOOLS } from "./tools";
import { creditClass, creditsOf } from "./credits";
import { knownKind, usageKind } from "./usage";
import { relayRefusal, toolClass } from "./connection-permissions";
import { FakeKV } from "./test-support/fake-kv";
import type { Env } from "./types";

const PHONE = "15555550199";
const JWT_SECRET = "group-admin-jwt-secret";
const PHONE_REF_SECRET = "group-admin-phone-ref-secret";
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);

function sqlite(): { sql: SqlLike; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query)
        ? (statement.all(...(bindings as never[])) as Record<string, unknown>[])
        : (statement.run(...(bindings as never[])), []);
      return { toArray: () => rows };
    },
  };
  return { sql, db };
}

function makeLedgers(envRef: { env: Env }) {
  const objects = new Map<string, UsageLedger>();
  const dbs = new Map<string, DatabaseSync>();
  const pending: Promise<unknown>[] = [];
  return {
    idFromName: (name: string) => name,
    get: (id: string) => {
      if (!objects.has(id)) {
        const { sql, db } = sqlite();
        dbs.set(id, db);
        const state = {
          storage: {
            sql,
            transactionSync: <T>(fn: () => T) => fn(),
            getAlarm: async () => 1,
            setAlarm: async () => undefined,
          },
          waitUntil: (p: Promise<unknown>) => void pending.push(p),
        };
        objects.set(id, new UsageLedger(state as never, envRef.env));
      }
      return objects.get(id)!;
    },
    dbOf: (id: string) => dbs.get(id),
    settle: () => Promise.all(pending.splice(0)),
  };
}

async function jwtFor(phone = PHONE): Promise<string> {
  return new SignJWT({ phoneNumber: phone })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(JWT_SECRET));
}

function mockPlanFetch(tier: string | null, status = 200) {
  return vi.fn(async (url: string) => {
    if (!String(url).endsWith("/__internal/mcp-ledger/plan")) {
      throw new Error(`unexpected fetch: ${url}`);
    }
    if (status !== 200 || !tier) {
      return new Response("unavailable", { status: status === 200 ? 503 : status });
    }
    return Response.json({
      tier,
      period: "month",
      unit: "credits",
      limit: tier === "business" ? 1000 : tier === "business_agent" ? 4000 : 100,
      pool: null,
      enforced_by: "none",
      enforce: false,
      ttl_seconds: 60,
    });
  });
}

// ─── 1. Business gating & plan tier classification (mcp-group-admin.BUSINESS.*) ──

describe("mcp-group-admin.BUSINESS — Business plan tier & action classification", () => {
  it("BUSINESS.1 — allows BUSINESS, BUSINESS_AGENT, and internal tiers; fails closed on everything else", () => {
    for (const allowed of [
      "business",
      "BUSINESS",
      "business_agent",
      "BUSINESS_AGENT",
      "internal",
      "INTERNAL",
      { tier: "business" },
      { tier: "business_agent" },
      { plan: "BUSINESS" },
      { plan: "BUSINESS_AGENT" },
    ]) {
      expect(isBusinessPlanTier(allowed), JSON.stringify(allowed)).toBe(true);
    }

    for (const denied of [
      "free",
      "FREE",
      "basic",
      "BASIC",
      "lite",
      "LITE_2026",
      "pro",
      "PRO",
      "lifetime",
      "LOCAL_LIFETIME",
      "disabled",
      "blocked",
      "unlimited",
      "",
      null,
      undefined,
      {},
      { tier: "pro" },
      { tier: "free" },
      { tier: "unlimited" },
      { plan: "PRO" },
    ]) {
      expect(isBusinessPlanTier(denied as any), JSON.stringify(denied)).toBe(false);
    }
  });

  it("BUSINESS.1, BUSINESS.3 — identifies group/community admin actions and leaves reads & announcements untouched", () => {
    // All manage_groups actions are governed
    for (const act of [
      "create", "add_members", "remove_members", "promote", "demote",
      "list_join_requests", "approve_join_requests", "reject_join_requests",
      "set_name", "set_description", "set_photo", "set_settings",
      "get_invite_link", "reset_invite_link", "leave",
    ]) {
      expect(isGroupAdminAction("manage_groups", act), act).toBe(true);
    }
    // Community admin actions are governed
    for (const act of [
      "create", "add_groups", "remove_groups", "set_name", "set_description", "set_photo",
      "promote", "demote", "list_join_requests", "approve_join_requests", "reject_join_requests", "deactivate",
    ]) {
      expect(isGroupAdminAction("manage_communities", act), act).toBe(true);
    }
    // Community announcements & legacy reads are NOT governed by group-admin gate
    for (const act of ["announce", "schedule_announcement", "cancel", "list", "get", "digest"]) {
      expect(isGroupAdminAction("manage_communities", act), act).toBe(false);
    }
    // Existing read tools are NEVER governed
    for (const tool of ["list_groups", "get_group", "list_communities", "get_community", "get_community_digest"]) {
      expect(isGroupAdminAction(tool, "list"), tool).toBe(false);
    }
    // Read admin actions & destructive admin actions
    expect(isGroupAdminReadAction("manage_groups", "list_join_requests")).toBe(true);
    expect(isGroupAdminReadAction("manage_groups", "get_invite_link")).toBe(true);
    expect(isGroupAdminReadAction("manage_communities", "list_join_requests")).toBe(true);
    expect(isGroupAdminReadAction("manage_groups", "create")).toBe(false);

    expect(isGroupAdminDestructiveAction("manage_groups", "remove_members")).toBe(true);
    expect(isGroupAdminDestructiveAction("manage_groups", "leave")).toBe(true);
    expect(isGroupAdminDestructiveAction("manage_groups", "reset_invite_link")).toBe(true);
    expect(isGroupAdminDestructiveAction("manage_communities", "deactivate")).toBe(true);
    expect(isGroupAdminDestructiveAction("manage_groups", "set_name")).toBe(false);
  });

  it("BUSINESS.1 — Business gate runs FIRST before circuit breaker and level=off, including for read admin actions", () => {
    const store = new GroupAdminStore(sqlite().sql);
    store.saveSettings({ level: "off", now: T0 });
    store.tripBreaker({ reason: "whatsapp_rate_limit", now: T0 });

    const res = store.check({ tool: "manage_groups", action: "create", now: T0 + 1000, isBusiness: false });
    expect(res).toEqual({
      allowed: false,
      code: "business_required",
      message: GROUP_ADMIN_BUSINESS_MESSAGE,
      upgradeUrl: GROUP_ADMIN_UPGRADE_URL,
    });

    const readRes = store.check({ tool: "manage_groups", action: "get_invite_link", now: T0 + 1000, isBusiness: false });
    expect(readRes.allowed).toBe(false);
    if (!readRes.allowed) expect(readRes.code).toBe("business_required");
  });
});

// ─── 2. GroupAdminStore limits, levels, clamping & circuit breaker (mcp-group-admin.LIMITS.*) ──

describe("mcp-group-admin.LIMITS — Risk levels, rolling caps, spacing, hard ceiling & circuit breaker", () => {
  it("LIMITS.1-2 — bundled DEFAULT_GROUP_ADMIN_LIMITS match exact Safe, Balanced (~2x), and Hard Ceiling values", () => {
    expect(DEFAULT_GROUP_ADMIN_LIMITS.safe).toEqual({
      create: { daily: 3, minGapSec: 600 },
      add_members: { daily: 20, maxPerCall: 5, minSpacingSec: 30, maxSpacingSec: 90 },
      remove_members: { daily: 30 },
      promote_demote: { daily: 30 },
      approve_join_requests: { daily: 100, maxBatchSize: 10, minPauseSec: 3, maxPauseSec: 8 },
      meta_settings: { dailyPerGroup: 10 },
      reset_invite_link: { dailyPerGroup: 5 },
    });
    expect(DEFAULT_GROUP_ADMIN_LIMITS.balanced).toEqual({
      create: { daily: 6, minGapSec: 300 },
      add_members: { daily: 40, maxPerCall: 5, minSpacingSec: 20, maxSpacingSec: 60 },
      remove_members: { daily: 60 },
      promote_demote: { daily: 60 },
      approve_join_requests: { daily: 200, maxBatchSize: 10, minPauseSec: 2, maxPauseSec: 5 },
      meta_settings: { dailyPerGroup: 20 },
      reset_invite_link: { dailyPerGroup: 10 },
    });
    expect(DEFAULT_GROUP_ADMIN_LIMITS.hardCeiling).toEqual({
      create: { daily: 10, minGapSec: 180 },
      add_members: { daily: 60, maxPerCall: 5, minSpacingSec: 15, maxSpacingSec: 60 },
      remove_members: { daily: 100 },
      promote_demote: { daily: 100 },
      approve_join_requests: { daily: 300, maxBatchSize: 10, minPauseSec: 2, maxPauseSec: 5 },
      meta_settings: { dailyPerGroup: 30 },
      reset_invite_link: { dailyPerGroup: 15 },
    });
    expect(DEFAULT_GROUP_ADMIN_LIMITS.circuitBreakerMs).toBe(24 * 3600 * 1000);
  });

  it("LIMITS.1 — default level is safe; off blocks writes while allowing read admin actions", () => {
    const store = new GroupAdminStore(sqlite().sql);
    expect(store.getState(T0).level).toBe("safe");

    store.saveSettings({ level: "off", now: T0 });
    const write = store.check({ tool: "manage_groups", action: "set_name", targetHash: "aaaaaaaaaaaaaaaa", now: T0, isBusiness: true });
    expect(write.allowed).toBe(false);
    if (!write.allowed) expect(write.code).toBe("disabled");

    // Read admin actions bypass level=off and mutation rate counters (still require Business)
    const read1 = store.check({ tool: "manage_groups", action: "list_join_requests", now: T0, isBusiness: true });
    expect(read1.allowed).toBe(true);
    const read2 = store.check({ tool: "manage_groups", action: "get_invite_link", now: T0, isBusiness: true });
    expect(read2.allowed).toBe(true);
  });

  it("LIMITS.1 — custom caps are ALWAYS clamped to [1, hardCeiling] server-side", () => {
    const store = new GroupAdminStore(sqlite().sql);
    const saved = store.saveSettings({
      level: "custom",
      acceptedRisk: true,
      custom: {
        create: 999,
        createMinGapSec: 5,
        add_members: 500,
        addMembersMinSpacingSec: 1,
        addMembersMaxSpacingSec: 2,
        remove_members: 0,
        promote_demote: -10,
        approve_join_requests: 9999,
        meta_settings: 100,
        reset_invite_link: 50,
      },
      now: T0,
    });
    expect(saved.level).toBe("custom");
    expect(saved.acceptedRisk).toBe(true);
    expect(saved.effectiveLimits.create).toEqual({ daily: 10, minGapSec: 180 });
    expect(saved.effectiveLimits.add_members).toEqual({ daily: 60, maxPerCall: 5, minSpacingSec: 15, maxSpacingSec: 15 });
    expect(saved.effectiveLimits.remove_members).toEqual({ daily: 1 });
    expect(saved.effectiveLimits.promote_demote).toEqual({ daily: 1 });
    expect(saved.effectiveLimits.approve_join_requests.daily).toBe(300);
    expect(saved.effectiveLimits.approve_join_requests.maxBatchSize).toBe(10);
    expect(saved.effectiveLimits.meta_settings).toEqual({ dailyPerGroup: 30 });
    expect(saved.effectiveLimits.reset_invite_link).toEqual({ dailyPerGroup: 15 });
  });

  it("LIMITS.2 — enforces create 10-min spacing (600s) and rolling 24h cap (3/day Safe, 6/day Balanced)", () => {
    const store = new GroupAdminStore(sqlite().sql);

    // 1st create allowed
    expect(store.check({ tool: "manage_groups", action: "create", now: T0, isBusiness: true }).allowed).toBe(true);
    expect(store.record({ eventId: "c1", tool: "manage_groups", action: "create", now: T0 })).toEqual({ recorded: true, duplicate: false });

    // 5 min later: refused by 600s min-gap
    const tooSoon = store.check({ tool: "manage_groups", action: "create", now: T0 + 300_000, isBusiness: true });
    expect(tooSoon.allowed).toBe(false);
    if (!tooSoon.allowed) {
      expect(tooSoon.code).toBe("min_gap");
      expect(tooSoon.retryAfterSec).toBe(300);
    }

    // 10 min later: 2nd create (community create shares create bucket) allowed
    const t2 = T0 + 600_000;
    expect(store.check({ tool: "manage_communities", action: "create", now: t2, isBusiness: true }).allowed).toBe(true);
    store.record({ eventId: "c2", tool: "manage_communities", action: "create", now: t2 });

    // 20 min later: 3rd create allowed
    const t3 = T0 + 1_200_000;
    expect(store.check({ tool: "manage_groups", action: "create", now: t3, isBusiness: true }).allowed).toBe(true);
    store.record({ eventId: "c3", tool: "manage_groups", action: "create", now: t3 });

    // 30 min later: 4th create hits Safe 3/day cap
    const t4 = T0 + 1_800_000;
    const capped = store.check({ tool: "manage_groups", action: "create", now: t4, isBusiness: true });
    expect(capped.allowed).toBe(false);
    if (!capped.allowed) {
      expect(capped.code).toBe("daily_limit");
      expect(capped.used).toBe(3);
      expect(capped.limit).toBe(3);
    }

    // Switching to Balanced allows 6/day with 300s gap
    store.saveSettings({ level: "balanced", acceptedRisk: true, now: t4 });
    expect(store.check({ tool: "manage_groups", action: "create", now: t4, isBusiness: true }).allowed).toBe(true);

    // Back to Safe: after 24h from c1, rolling window opens up a slot
    store.saveSettings({ level: "safe", now: T0 + ROLLING_WINDOW_MS + 1 });
    expect(store.check({ tool: "manage_groups", action: "create", now: T0 + ROLLING_WINDOW_MS + 1, isBusiness: true }).allowed).toBe(true);
  });

  it("LIMITS.2 — enforces add_members <= 5 per call and 20/day Safe rolling cap", () => {
    const store = new GroupAdminStore(sqlite().sql);

    // 6 members in one call -> per_call_limit
    const overBatch = store.check({ tool: "manage_groups", action: "add_members", count: 6, now: T0, isBusiness: true });
    expect(overBatch.allowed).toBe(false);
    if (!overBatch.allowed) {
      expect(overBatch.code).toBe("per_call_limit");
      expect(overBatch.limit).toBe(5);
    }

    // 4 calls of 5 = 20 members
    for (let i = 0; i < 4; i++) {
      const ok = store.check({ tool: "manage_groups", action: "add_members", count: 5, now: T0 + i * 60_000, isBusiness: true });
      expect(ok.allowed).toBe(true);
      store.record({ eventId: `add_${i}`, tool: "manage_groups", action: "add_members", count: 5, now: T0 + i * 60_000 });
    }

    // 21st member fails daily_limit
    const overDay = store.check({ tool: "manage_groups", action: "add_members", count: 1, now: T0 + 300_000, isBusiness: true });
    expect(overDay.allowed).toBe(false);
    if (!overDay.allowed) {
      expect(overDay.code).toBe("daily_limit");
      expect(overDay.used).toBe(20);
      expect(overDay.limit).toBe(20);
    }
  });

  it("LIMITS.2 — enforces per-group caps independently per group (meta_settings 10/day, reset_invite_link 5/day)", () => {
    const store = new GroupAdminStore(sqlite().sql);
    const groupA = "1111111111111111";
    const groupB = "2222222222222222";

    // Fill groupA meta_settings to 10/day across set_name/set_description/set_photo/set_settings
    const metaActions = ["set_name", "set_description", "set_photo", "set_settings"];
    for (let i = 0; i < 10; i++) {
      const action = metaActions[i % metaActions.length];
      expect(store.check({ tool: "manage_groups", action, targetHash: groupA, now: T0 + i * 1000, isBusiness: true }).allowed).toBe(true);
      store.record({ eventId: `meta_${i}`, tool: "manage_groups", action, targetHash: groupA, now: T0 + i * 1000 });
    }

    const blockedA = store.check({ tool: "manage_groups", action: "set_name", targetHash: groupA, now: T0 + 20_000, isBusiness: true });
    expect(blockedA.allowed).toBe(false);
    if (!blockedA.allowed) {
      expect(blockedA.code).toBe("per_group_daily_limit");
      expect(blockedA.used).toBe(10);
      expect(blockedA.limit).toBe(10);
    }

    // groupB is unaffected
    expect(store.check({ tool: "manage_groups", action: "set_name", targetHash: groupB, now: T0 + 20_000, isBusiness: true }).allowed).toBe(true);

    // Fill groupA reset_invite_link to 5/day
    for (let i = 0; i < 5; i++) {
      store.record({ eventId: `inv_${i}`, tool: "manage_groups", action: "reset_invite_link", targetHash: groupA, now: T0 + i * 1000 });
    }
    const blockedInv = store.check({ tool: "manage_groups", action: "reset_invite_link", targetHash: groupA, now: T0 + 20_000, isBusiness: true });
    expect(blockedInv.allowed).toBe(false);
    if (!blockedInv.allowed) expect(blockedInv.code).toBe("per_group_daily_limit");
    expect(store.check({ tool: "manage_groups", action: "reset_invite_link", targetHash: groupB, now: T0 + 20_000, isBusiness: true }).allowed).toBe(true);
  });

  it("LIMITS.2 — enforces idempotent eventId recording and prunes events older than 48h", () => {
    const { sql, db } = sqlite();
    const store = new GroupAdminStore(sql);

    expect(store.record({ eventId: "evt_dup_1", tool: "manage_groups", action: "promote", count: 10, now: T0 })).toEqual({
      recorded: true,
      duplicate: false,
    });
    expect(store.record({ eventId: "evt_dup_1", tool: "manage_groups", action: "promote", count: 10, now: T0 + 5000 })).toEqual({
      recorded: false,
      duplicate: true,
    });
    expect(store.getState(T0 + 5000).used.promote_demote).toBe(10);

    // 49h later: recording a new event prunes the old row
    const later = T0 + 49 * 3600 * 1000;
    store.record({ eventId: "evt_new", tool: "manage_groups", action: "demote", count: 1, now: later });
    const rows = db.prepare(`SELECT id FROM group_admin_event`).all() as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toEqual(["evt_new"]);
  });

  it("LIMITS.6 — 24h circuit breaker blocks all admin actions, survives settings changes, and expires after 24h", () => {
    const store = new GroupAdminStore(sqlite().sql);
    const tripped = store.tripBreaker({ reason: "whatsapp_429", now: T0, durationMs: 1000 }); // <24h clamped up to 24h
    expect(tripped.breakerUntil).toBe(T0 + MIN_CIRCUIT_BREAKER_MS);

    // Changing settings does NOT clear the breaker
    store.saveSettings({ level: "balanced", acceptedRisk: true, now: T0 + 5000 });

    const during = store.check({ tool: "manage_groups", action: "set_name", targetHash: "aaaaaaaaaaaaaaaa", now: T0 + 3600_000, isBusiness: true });
    expect(during.allowed).toBe(false);
    if (!during.allowed) {
      expect(during.code).toBe("circuit_breaker");
      expect(during.breakerUntil).toBe(T0 + MIN_CIRCUIT_BREAKER_MS);
      expect(during.retryAfterSec).toBe(23 * 3600);
    }

    // After 24h: breaker automatically clears
    const after = store.check({ tool: "manage_groups", action: "set_name", targetHash: "aaaaaaaaaaaaaaaa", now: T0 + MIN_CIRCUIT_BREAKER_MS + 1, isBusiness: true });
    expect(after.allowed).toBe(true);
    expect(store.getState(T0 + MIN_CIRCUIT_BREAKER_MS + 1).breakerActive).toBe(false);
  });

  it("LIMITS.6 — isRateLimitErrorText detects WhatsApp rate / too many / 429 / 463 / 475 errors without false positives", () => {
    for (const msg of [
      "WhatsApp error 429: Too Many Requests",
      "iq error status 463",
      "code 475 rate limited",
      "rate-overlimit",
      "resource-limit exceeded",
      "You added too many members recently. Wait 24 hours.",
      "Action blocked by WhatsApp",
    ]) {
      expect(isRateLimitErrorText(msg), msg).toBe(true);
    }
    for (const ok of [
      "",
      "not-admin: you must be an admin of this group",
      "Group 120363429123456@g.us not found",
      "Invalid confirmation_token",
    ]) {
      expect(isRateLimitErrorText(ok), ok).toBe(false);
    }
  });
});

// ─── 3. Flags, Tools, Schemas, Credits, Usage, Connection Permissions ───

describe("mcp-group-admin.FLAG, TOOLS, CONFIRM, LEDGER — visibility, schemas, credits, permissions", () => {
  it("FLAG.3 — group_admin feature shows manage_groups and manage_communities without leaking channel tools", () => {
    expect(readManageFeatures({ group_admin: true, other: "x" })).toEqual({ group_admin: true });
    expect(readManageFeatures({ group_admin: "true" })).toEqual({});

    expect([...visibleManageTools([{}])]).toEqual([]);
    expect([...visibleManageTools([{ group_admin: false }])]).toEqual([]);
    expect([...visibleManageTools([{ group_admin: true }])]).toEqual(["manage_groups", "manage_communities"]);
    // Existing channels_communities behavior unchanged when group_admin is absent
    expect([...visibleManageTools([{ channels_communities: true }])]).not.toContain("manage_groups");
    expect([...visibleManageTools([{ channels_communities: true }])]).toContain("manage_communities");
  });

  it("TOOLS.1, TOOLS.3, TOOLS.5 — manage_groups and extended manage_communities schemas validate safe inputs & reject unsafe photo sources", () => {
    const groups = TOOLS.find((t) => t.name === "manage_groups")!;
    const comms = TOOLS.find((t) => t.name === "manage_communities")!;
    expect(groups).toBeDefined();
    expect(comms).toBeDefined();

    // Valid manage_groups calls
    expect(groups.inputSchema.safeParse({ action: "create", name: "Team", members: ["15555550101@c.us"] }).success).toBe(true);
    expect(groups.inputSchema.safeParse({
      action: "set_settings", id: "120363000000000001@g.us", send: "admins", edit_info: "admins", approval_mode: true, disappearing: "7d",
    }).success).toBe(true);
    expect(groups.inputSchema.safeParse({
      action: "set_photo", id: "120363000000000001@g.us", attachment: { ref: "a".repeat(64) },
    }).success).toBe(true);
    expect(groups.inputSchema.safeParse({
      action: "set_photo", id: "120363000000000001@g.us", attachment: { name: "icon.png", mime: "image/png", dataB64: "YWJjZA==" },
    }).success).toBe(true);
    expect(groups.inputSchema.safeParse({ action: "set_photo", id: "120363000000000001@g.us", remove: true }).success).toBe(true);
    expect(groups.inputSchema.safeParse({ action: "remove_members", id: "120363000000000001@g.us", members: ["1@c.us"], confirmation_token: "tok" }).success).toBe(true);

    // Unsafe photo attachments rejected (URLs, paths, GIF, video)
    for (const badAtt of [
      { url: "https://evil.example/pic.jpg" },
      { path: "/etc/passwd" },
      { ref: "short" },
      { name: "a.gif", mime: "image/gif", dataB64: "YWJjZA==" },
      { name: "v.mp4", mime: "video/mp4", dataB64: "YWJjZA==" },
    ]) {
      expect(groups.inputSchema.safeParse({ action: "set_photo", id: "1@g.us", attachment: badAtt }).success, JSON.stringify(badAtt)).toBe(false);
      expect(comms.inputSchema.safeParse({ action: "set_photo", id: "1@g.us", attachment: badAtt }).success, JSON.stringify(badAtt)).toBe(false);
    }

    // Valid extended manage_communities calls
    for (const sample of [
      { action: "set_name", id: "2@g.us", name: "New Name" },
      { action: "set_description", id: "2@g.us", description: "Updated" },
      { action: "set_photo", id: "2@g.us", remove: true },
      { action: "promote", id: "2@g.us", members: ["1@c.us"] },
      { action: "demote", id: "2@g.us", members: ["1@c.us"] },
      { action: "list_join_requests", id: "2@g.us" },
      { action: "approve_join_requests", id: "2@g.us", members: ["1@c.us"] },
      { action: "reject_join_requests", id: "2@g.us", members: ["1@c.us"] },
      { action: "deactivate", id: "2@g.us", confirmation_token: "tok_123" },
    ]) {
      expect(comms.inputSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(true);
    }
  });

  it("LEDGER.1 — credits classify list_join_requests and get_invite_link as read (1) and mutations as change (1); usageKind tracks actions", () => {
    expect(creditClass("manage_groups", "list_join_requests")).toBe("read");
    expect(creditClass("manage_groups", "get_invite_link")).toBe("read");
    expect(creditClass("manage_communities", "list_join_requests")).toBe("read");
    expect(creditsOf("manage_groups", "list_join_requests")).toBe(1);
    expect(creditsOf("manage_groups", "get_invite_link")).toBe(1);

    for (const act of ["create", "add_members", "remove_members", "promote", "demote", "approve_join_requests", "set_name", "set_settings", "reset_invite_link", "leave"]) {
      expect(creditClass("manage_groups", act), act).toBe("change");
      expect(creditsOf("manage_groups", act), act).toBe(1);
      expect(usageKind("manage_groups", { action: act }), act).toBe(act);
      expect(knownKind("manage_groups", act), act).toBe(act);
    }
    expect(creditClass("manage_communities", "deactivate")).toBe("change");
    expect(creditClass("manage_communities", "announce")).toBe("send");
    expect(creditsOf("manage_communities", "announce")).toBe(2);
    expect(usageKind("manage_communities", { action: "deactivate" })).toBe("deactivate");
  });

  it("CONFIRM.4 — connection-permissions classify read actions as read and admin writes as send (blocked on read/organize connections)", () => {
    expect(toolClass("manage_groups", { action: "list_join_requests" })).toEqual({ class: "read", cap: "contacts" });
    expect(toolClass("manage_groups", { action: "get_invite_link" })).toEqual({ class: "read", cap: "contacts" });
    expect(toolClass("manage_communities", { action: "list_join_requests" })).toEqual({ class: "read", cap: "contacts" });
    expect(toolClass("manage_groups", { action: "create" })).toEqual({ class: "send", cap: "status_channels" });
    expect(toolClass("manage_communities", { action: "deactivate" })).toEqual({ class: "send", cap: "status_channels" });

    expect(relayRefusal("read", "manage_groups", "manage_groups", { action: "get_invite_link" })).toBeNull();
    expect(relayRefusal("read", "manage_groups", "manage_groups", { action: "remove_members" })).not.toBeNull();
    expect(relayRefusal("organize", "manage_groups", "manage_groups", { action: "add_members" })).not.toBeNull();
    expect(relayRefusal("full", "manage_groups", "manage_groups", { action: "add_members" })).toBeNull();
  });
});

// ─── 4. HTTP endpoints (/ext/usage/group-admin/*) & RelayMCP integration ──

describe("mcp-group-admin.BUSINESS.2, LIMITS.1-6 — HTTP endpoints & RelayMCP server-side enforcement", () => {
  afterEach(() => vi.restoreAllMocks());

  async function setupWorld(opts: {
    planTier?: string | null;
    planStatus?: number;
    envExtra?: Record<string, string>;
    features?: Record<string, boolean>;
    roomHandler?: (method: string, params: Record<string, unknown>) => Promise<any>;
  } = {}) {
    const envRef = { env: {} as Env };
    const ns = makeLedgers(envRef);
    const roomCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const room = {
      calls: roomCalls,
      async watchManage() {
        return { group_admin: true, channels_communities: true, ...opts.features };
      },
      async meteringPhone() {
        return PHONE;
      },
      async handleMcpRequestSettled(method: string, params: Record<string, unknown>) {
        roomCalls.push({ method, params });
        if (opts.roomHandler) return opts.roomHandler(method, params);
        return { ok: true, result: { ok: true } };
      },
    };

    envRef.env = {
      OAUTH_KV: new FakeKV(),
      USAGE_LEDGER_ENABLED: "on",
      USAGE_LEDGER: ns,
      RELAY_ROOM: { idFromName: (name: string) => name, get: () => room },
      INTERNAL_API_BASE_URL: "https://api.test",
      INTERNAL_API_KEY: "internal-api-key",
      JWT_SECRET,
      PHONE_REF_SECRET,
      EPHEMERAL_STATE_SECRET: "ephemeral",
      ...opts.envExtra,
    } as unknown as Env;

    const fetcher = mockPlanFetch(opts.planTier === undefined ? "business" : opts.planTier, opts.planStatus ?? 200);
    vi.stubGlobal("fetch", fetcher);

    const accountRef = (await deriveAccountRef(PHONE, PHONE_REF_SECRET))!;
    const waits: Promise<unknown>[] = [];
    const agent = new RelayMCP({ id: { toString: () => "ab".repeat(32) } } as any, envRef.env as any);
    (agent as any).props = { accountRef };
    (agent as any).ctx = { id: { toString: () => "ab".repeat(32) }, waitUntil: (p: Promise<unknown>) => waits.push(p) };
    await agent.init();

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await (agent as any).server.connect(serverT);
    const client = new Client({ name: "test-client", version: "1" });
    await client.connect(clientT);

    const settle = async () => {
      await Promise.all(waits.splice(0));
      await ns.settle();
    };

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as any;
      await settle();
      return res;
    };

    const handler = createFetchHandler({ fetch: async () => new Response("next") });
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext;
    const token = await jwtFor(PHONE);
    const http = async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has("Authorization") && init.method !== "OPTIONS") {
        headers.set("Authorization", `Bearer ${token}`);
      }
      const res = await handler(new Request(`https://mcp.kaptionai.com${path}`, { ...init, headers }), envRef.env, ctx);
      await settle();
      return res;
    };

    return { env: envRef.env, ns, accountRef, room, callTool, http, fetcher };
  }

  it("HTTP endpoints enforce JWT auth, hash targetId (no raw JIDs persisted), clamp settings, and trip breaker", async () => {
    const w = await setupWorld({ planTier: "business" });
    const rawJid = "120363999888777666@g.us";
    const expectedHash = await hashTargetId(rawJid);
    expect(expectedHash).toMatch(/^[a-f0-9]{16}$/);

    // Unauthenticated rejected with 401
    const unauth = await w.http("/ext/usage/group-admin/state", { headers: { Authorization: "" } });
    expect(unauth.status).toBe(401);

    // CORS preflight
    const opt = await w.http("/ext/usage/group-admin/check", { method: "OPTIONS" });
    expect(opt.status).toBe(204);
    expect(opt.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // Check allowed for Business
    const chk = await w.http("/ext/usage/group-admin/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "manage_groups", action: "set_name", targetId: rawJid }),
    });
    expect(chk.status).toBe(200);
    const chkBody = (await chk.json()) as any;
    expect(chkBody.allowed).toBe(true);
    expect(chkBody.level).toBe("safe");

    // Record idempotently & verify raw JID is NEVER persisted in SQLite
    const rec1 = await w.http("/ext/usage/group-admin/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ eventId: "local:evt_1", tool: "manage_groups", action: "set_name", targetId: rawJid }),
    });
    expect(await rec1.json()).toMatchObject({ ok: true, recorded: true, duplicate: false });

    const rec2 = await w.http("/ext/usage/group-admin/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ eventId: "local:evt_1", tool: "manage_groups", action: "set_name", targetId: rawJid }),
    });
    expect(await rec2.json()).toMatchObject({ ok: true, recorded: false, duplicate: true });

    const db = w.ns.dbOf(`usage:${w.accountRef}`)!;
    const rows = db.prepare(`SELECT target_hash FROM group_admin_event`).all() as Array<{ target_hash: string }>;
    expect(rows).toEqual([{ target_hash: expectedHash }]);
    expect(JSON.stringify(rows)).not.toContain(rawJid);

    // Save custom settings with over-ceiling values -> clamped server-side
    const setRes = await w.http("/ext/usage/group-admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ level: "custom", acceptedRisk: true, custom: { create: 999, reset_invite_link: 99 } }),
    });
    expect(setRes.status).toBe(200);
    const setBody = (await setRes.json()) as any;
    expect(setBody.effectiveLimits.create.daily).toBe(10);
    expect(setBody.effectiveLimits.reset_invite_link.dailyPerGroup).toBe(15);

    // Trip breaker via HTTP -> state & check reflect active breaker
    const tripRes = await w.http("/ext/usage/group-admin/trip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "whatsapp_429" }),
    });
    expect(tripRes.status).toBe(200);
    const stateRes = await w.http("/ext/usage/group-admin/state");
    const stateBody = (await stateRes.json()) as any;
    expect(stateBody.breakerActive).toBe(true);
    expect(stateBody.isBusiness).toBe(true);

    const blocked = await w.http("/ext/usage/group-admin/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: "manage_groups", action: "set_name", targetId: rawJid }),
    });
    expect(await blocked.json()).toMatchObject({ allowed: false, code: "circuit_breaker" });
  });

  it("BUSINESS.2 — dev plan override header is ignored unless ALLOW_TEST_PLAN_OVERRIDE === 'true'", async () => {
    const prodLike = await setupWorld({ planTier: "pro" });
    const denied = await prodLike.http("/ext/usage/group-admin/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Kaption-Test-Plan": "business" },
      body: JSON.stringify({ tool: "manage_groups", action: "create" }),
    });
    expect(await denied.json()).toMatchObject({ allowed: false, code: "business_required" });

    const devAllowed = await setupWorld({ planTier: "pro", envExtra: { ALLOW_TEST_PLAN_OVERRIDE: "true" } });
    const ok = await devAllowed.http("/ext/usage/group-admin/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Kaption-Test-Plan": "business" },
      body: JSON.stringify({ tool: "manage_groups", action: "create" }),
    });
    expect(await ok.json()).toMatchObject({ allowed: true });
  });

  it("BUSINESS.1-3 — RelayMCP refuses non-Business (Pro) BEFORE forwarding to RelayRoom; existing reads & announcements stay unaffected", async () => {
    const w = await setupWorld({ planTier: "pro" });

    // manage_groups refused before RelayRoom
    const res1 = await w.callTool("manage_groups", { action: "create", name: "Test Group" });
    expect(res1.isError).toBe(true);
    expect(res1.content[0].text).toContain("Group management is part of Kaption Business");
    expect(w.room.calls).toEqual([]);

    // manage_communities admin action refused before RelayRoom
    const res2 = await w.callTool("manage_communities", { action: "set_name", id: "2@g.us", name: "New" });
    expect(res2.isError).toBe(true);
    expect(res2.content[0].text).toContain("Group management is part of Kaption Business");
    expect(w.room.calls).toEqual([]);

    // Existing read tools (list_groups, get_group) and community announce still work for Pro!
    const res3 = await w.callTool("list_groups", {});
    expect(res3.isError).toBeFalsy();
    const res4 = await w.callTool("manage_communities", { action: "announce", id: "2@g.us", text: "Hello" });
    expect(res4.isError).toBeFalsy();
    expect(w.room.calls.map((c) => c.method)).toEqual(["list_groups", "manage_communities"]);
  });

  it("BUSINESS.2 — RelayMCP fails closed when rest-api plan lookup fails (503)", async () => {
    const w = await setupWorld({ planTier: null, planStatus: 503 });
    const res = await w.callTool("manage_groups", { action: "create", name: "Test" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Group management is part of Kaption Business");
    expect(w.room.calls).toEqual([]);
  });

  it("LIMITS.2, CONFIRM.1 — RelayMCP forwards Business calls, skips recording destructive previews, and blocks once cap is hit", async () => {
    const w = await setupWorld({ planTier: "business" });
    const groupId = "120363000000000001@g.us";

    // Preview of reset_invite_link (no confirmation_token) is forwarded but NOT recorded
    const preview = await w.callTool("manage_groups", { action: "reset_invite_link", id: groupId });
    expect(preview.isError).toBeFalsy();
    expect(w.room.calls).toHaveLength(1);

    // Execute 5 confirmed reset_invite_link calls (Safe limit = 5/day per group)
    for (let i = 0; i < 5; i++) {
      const ok = await w.callTool("manage_groups", { action: "reset_invite_link", id: groupId, confirmation_token: `tok_${i}` });
      expect(ok.isError, `call ${i}`).toBeFalsy();
    }
    expect(w.room.calls).toHaveLength(6);

    // 6th confirmed call is blocked BEFORE reaching RelayRoom!
    const blocked = await w.callTool("manage_groups", { action: "reset_invite_link", id: groupId, confirmation_token: "tok_5" });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain("Daily safety limit reached");
    expect(w.room.calls).toHaveLength(6); // never forwarded!
  });

  it("LIMITS.6 — RelayMCP trips 24h circuit breaker when extension returns a WhatsApp rate error, blocking subsequent calls before RelayRoom", async () => {
    const w = await setupWorld({
      planTier: "business",
      roomHandler: async () => ({ ok: false, message: "WhatsApp error 429: rate-overlimit, wait 24 hours", code: -32000 }),
    });

    // 1st call reaches extension and fails with rate-limit error -> trips 24h circuit breaker
    const first = await w.callTool("manage_groups", { action: "add_members", id: "1@g.us", members: ["15555550101@c.us"] });
    expect(first.isError).toBe(true);
    expect(w.room.calls).toHaveLength(1);

    // 2nd call is immediately blocked by circuit breaker BEFORE reaching RelayRoom
    const second = await w.callTool("manage_groups", { action: "set_name", id: "1@g.us", name: "Renamed" });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain("paused until");
    expect(w.room.calls).toHaveLength(1); // never forwarded!
  });
});
