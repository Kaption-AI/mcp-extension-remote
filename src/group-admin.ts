/**
 * mcp-group-admin (kaptionai features/mcp/mcp-group-admin.feature.yaml) — server-side Business plan gating,
 * per-account risk-level rate limits, hard ceilings, and 24-hour WhatsApp rate-limit circuit breaker.
 *
 * Pure logic + SQLite store over SqlLike (no Durable Object runtime dependency, so tests run on node:sqlite).
 *
 * Conservative Safe defaults derive from ecosystem reports (whatsapp-web.js #2158, Baileys #1869) and
 * WhatsApp Help Center guidance ("wait 24 hours after adding too many"). WhatsApp publishes no official limits.
 */
import type { SqlLike } from "./usage-ledger";
import type { LedgerPlan } from "./ledger-windows";

export const GROUP_ADMIN_UPGRADE_URL = "https://web.whatsapp.com/#kaption-plans";
export const GROUP_ADMIN_BUSINESS_MESSAGE =
  "Group management is part of Kaption Business. Upgrade to Kaption Business at https://web.whatsapp.com/#kaption-plans to unlock group and community admin tools.";

export const ROLLING_WINDOW_MS = 24 * 3600 * 1000;
export const EVENT_RETENTION_MS = 48 * 3600 * 1000;
export const MIN_CIRCUIT_BREAKER_MS = 24 * 3600 * 1000;

export type GroupAdminRiskLevel = "off" | "safe" | "balanced" | "custom";

export const GROUP_ADMIN_RISK_LEVELS: readonly GroupAdminRiskLevel[] = ["off", "safe", "balanced", "custom"];

export type GroupAdminBucket =
  | "create"
  | "add_members"
  | "remove_members"
  | "promote_demote"
  | "approve_join_requests"
  | "meta_settings"
  | "reset_invite_link";

export interface EffectiveGroupAdminLimits {
  create: { daily: number; minGapSec: number };
  add_members: { daily: number; maxPerCall: number; minSpacingSec: number; maxSpacingSec: number };
  remove_members: { daily: number };
  promote_demote: { daily: number };
  approve_join_requests: { daily: number; maxBatchSize: number; minPauseSec: number; maxPauseSec: number };
  meta_settings: { dailyPerGroup: number };
  reset_invite_link: { dailyPerGroup: number };
  circuitBreakerMs: number;
}

export interface GroupAdminLimitsConfig {
  safe: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">;
  balanced: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">;
  hardCeiling: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">;
  circuitBreakerMs: number;
}

/**
 * mcp-group-admin.LIMITS.1-4, FLAG.2 — bundled conservative defaults (remotely adjustable via MCP_GROUP_ADMIN_LIMITS).
 * Safe is the default; Balanced is ~2x Safe; Hard Ceiling is the server-enforced absolute maximum.
 */
export const DEFAULT_GROUP_ADMIN_LIMITS: Readonly<GroupAdminLimitsConfig> = Object.freeze({
  safe: Object.freeze({
    create: Object.freeze({ daily: 3, minGapSec: 600 }),
    add_members: Object.freeze({ daily: 20, maxPerCall: 5, minSpacingSec: 30, maxSpacingSec: 90 }),
    remove_members: Object.freeze({ daily: 30 }),
    promote_demote: Object.freeze({ daily: 30 }),
    approve_join_requests: Object.freeze({ daily: 100, maxBatchSize: 10, minPauseSec: 3, maxPauseSec: 8 }),
    meta_settings: Object.freeze({ dailyPerGroup: 10 }),
    reset_invite_link: Object.freeze({ dailyPerGroup: 5 }),
  }),
  balanced: Object.freeze({
    create: Object.freeze({ daily: 6, minGapSec: 300 }),
    add_members: Object.freeze({ daily: 40, maxPerCall: 5, minSpacingSec: 20, maxSpacingSec: 60 }),
    remove_members: Object.freeze({ daily: 60 }),
    promote_demote: Object.freeze({ daily: 60 }),
    approve_join_requests: Object.freeze({ daily: 200, maxBatchSize: 10, minPauseSec: 2, maxPauseSec: 5 }),
    meta_settings: Object.freeze({ dailyPerGroup: 20 }),
    reset_invite_link: Object.freeze({ dailyPerGroup: 10 }),
  }),
  hardCeiling: Object.freeze({
    create: Object.freeze({ daily: 10, minGapSec: 180 }),
    add_members: Object.freeze({ daily: 60, maxPerCall: 5, minSpacingSec: 15, maxSpacingSec: 60 }),
    remove_members: Object.freeze({ daily: 100 }),
    promote_demote: Object.freeze({ daily: 100 }),
    approve_join_requests: Object.freeze({ daily: 300, maxBatchSize: 10, minPauseSec: 2, maxPauseSec: 5 }),
    meta_settings: Object.freeze({ dailyPerGroup: 30 }),
    reset_invite_link: Object.freeze({ dailyPerGroup: 15 }),
  }),
  circuitBreakerMs: MIN_CIRCUIT_BREAKER_MS,
});

/** Per-action custom caps (daily numbers, plus optional spacing/gap overrides, all clamped to hardCeiling). */
export interface GroupAdminCustomCaps {
  create?: number;
  createMinGapSec?: number;
  add_members?: number;
  addMembersMinSpacingSec?: number;
  addMembersMaxSpacingSec?: number;
  remove_members?: number;
  promote_demote?: number;
  approve_join_requests?: number;
  meta_settings?: number;
  reset_invite_link?: number;
}

export interface GroupAdminRemaining {
  create: number;
  add_members: number;
  remove_members: number;
  promote_demote: number;
  approve_join_requests: number;
  meta_settings?: number;
  reset_invite_link?: number;
}

export type GroupAdminRefusalCode =
  | "business_required"
  | "circuit_breaker"
  | "disabled"
  | "per_call_limit"
  | "min_gap"
  | "daily_limit"
  | "per_group_daily_limit";

export type GroupAdminCheckResult =
  | {
      allowed: true;
      level: GroupAdminRiskLevel;
      effectiveLimits: EffectiveGroupAdminLimits;
      remaining: GroupAdminRemaining;
      breakerUntil: null;
    }
  | {
      allowed: false;
      code: GroupAdminRefusalCode;
      message: string;
      upgradeUrl?: string;
      retryAfterSec?: number;
      breakerUntil?: number | null;
      bucket?: GroupAdminBucket;
      used?: number;
      limit?: number;
      level?: GroupAdminRiskLevel;
      effectiveLimits?: EffectiveGroupAdminLimits;
    };

export interface GroupAdminCheckInput {
  tool: string;
  action: string;
  targetHash?: string;
  count?: number;
  now?: number;
  isBusiness: boolean;
  isDryRun?: boolean;
  configOverride?: unknown;
}

export interface GroupAdminRecordInput {
  eventId: string;
  tool: string;
  action: string;
  targetHash?: string;
  count?: number;
  now?: number;
}

export interface GroupAdminBreakerInfo {
  breakerUntil: number;
  breakerReason: string;
  retryAfterSec: number;
}

export interface GroupAdminStateSnapshot {
  level: GroupAdminRiskLevel;
  custom: GroupAdminCustomCaps | null;
  acceptedRisk: boolean;
  breakerActive: boolean;
  breakerUntil: number | null;
  breakerReason: string | null;
  retryAfterSec: number;
  updatedAt: number | null;
  effectiveLimits: EffectiveGroupAdminLimits;
  hardCeiling: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">;
  used: {
    create: number;
    add_members: number;
    remove_members: number;
    promote_demote: number;
    approve_join_requests: number;
  };
  remaining: GroupAdminRemaining;
}

// ─── Action classification ──────────────────────────────────────────────

export const MANAGE_GROUPS_ACTIONS: ReadonlySet<string> = new Set([
  "create",
  "add_members",
  "remove_members",
  "promote",
  "demote",
  "list_join_requests",
  "approve_join_requests",
  "reject_join_requests",
  "set_name",
  "set_description",
  "set_photo",
  "set_settings",
  "get_invite_link",
  "reset_invite_link",
  "leave",
]);

export const MANAGE_COMMUNITIES_ADMIN_ACTIONS: ReadonlySet<string> = new Set([
  "create",
  "add_groups",
  "remove_groups",
  "set_name",
  "set_description",
  "set_photo",
  "promote",
  "demote",
  "list_join_requests",
  "approve_join_requests",
  "reject_join_requests",
  "deactivate",
]);

const GROUP_ADMIN_READ_ACTIONS: ReadonlySet<string> = new Set(["list_join_requests", "get_invite_link"]);

/**
 * Identifies calls governed by the group-admin Business gate and rate limits:
 * all `manage_groups` actions, and admin actions on `manage_communities`.
 * Existing read tools (`list_groups`, `get_group`, `list_communities`, `get_community`, `get_community_digest`)
 * and community announcement/scheduler actions (`announce`, `schedule_announcement`, `cancel`, `list`, `get`, `digest`)
 * return false.
 */
export function isGroupAdminAction(tool: string, action: string | null | undefined): boolean {
  const act = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (!act) return false;
  if (tool === "manage_groups") return MANAGE_GROUPS_ACTIONS.has(act);
  if (tool === "manage_communities") return MANAGE_COMMUNITIES_ADMIN_ACTIONS.has(act);
  return false;
}

/** Read-only group-admin actions: require Business, bypass mutation rate counters. */
export function isGroupAdminReadAction(tool: string, action: string | null | undefined): boolean {
  if (!isGroupAdminAction(tool, action)) return false;
  const act = String(action).trim().toLowerCase();
  return GROUP_ADMIN_READ_ACTIONS.has(act);
}

/** mcp-group-admin.CONFIRM.1 — actions that require two-step confirmation via confirmation_token. */
export function isGroupAdminDestructiveAction(tool: string, action: string | null | undefined): boolean {
  const act = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (tool === "manage_groups") return act === "remove_members" || act === "leave" || act === "reset_invite_link";
  if (tool === "manage_communities") return act === "deactivate";
  return false;
}

/** Maps a group/community admin action to its rate-limit bucket, or null for read actions / non-admin calls. */
export function groupAdminBucket(tool: string, action: string | null | undefined): GroupAdminBucket | null {
  if (!isGroupAdminAction(tool, action)) return null;
  const act = String(action).trim().toLowerCase();
  if (GROUP_ADMIN_READ_ACTIONS.has(act)) return null;
  if (act === "create") return "create";
  if (act === "add_members") return "add_members";
  if (act === "remove_members" || act === "leave" || act === "deactivate") return "remove_members";
  if (act === "promote" || act === "demote") return "promote_demote";
  if (act === "approve_join_requests" || act === "reject_join_requests") return "approve_join_requests";
  if (act === "reset_invite_link") return "reset_invite_link";
  if (
    act === "set_name" ||
    act === "set_description" ||
    act === "set_photo" ||
    act === "set_settings" ||
    act === "add_groups" ||
    act === "remove_groups"
  ) {
    return "meta_settings";
  }
  return null;
}

const PER_GROUP_BUCKETS: ReadonlySet<GroupAdminBucket> = new Set(["meta_settings", "reset_invite_link"]);

// ─── Plan eligibility (mcp-group-admin.BUSINESS.1) ──────────────────────

const BUSINESS_TIERS: ReadonlySet<string> = new Set(["business", "business_agent", "internal"]);

/**
 * mcp-group-admin.BUSINESS.1 — checks whether a plan/tier qualifies for Kaption Business group admin.
 * Accepts LedgerPlan, `{ tier?, plan? }`, or a raw tier/plan string.
 * Only BUSINESS / BUSINESS_AGENT (and internal equivalent) pass; free, basic, lite, pro, lifetime,
 * blocked, disabled, unlimited, null, or unknown fail closed as false.
 */
export function isBusinessPlanTier(
  plan: LedgerPlan | { tier?: unknown; plan?: unknown } | string | null | undefined,
): boolean {
  if (!plan) return false;
  const raw =
    typeof plan === "string"
      ? plan
      : typeof plan === "object"
        ? (plan as { tier?: unknown; plan?: unknown }).tier ?? (plan as { plan?: unknown }).plan
        : null;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return BUSINESS_TIERS.has(normalized);
}

// ─── Rate-limit error detection (mcp-group-admin.LIMITS.6) ──────────────

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /rate[\s_-]?overlimit/i,
  /resource[\s_-]?limit/i,
  /rate[\s_-]?limit(?:ed|ing)?/i,
  /too\s+many\b/i,
  /wait\s+24\s+hours?/i,
  /temporarily\s+(?:restricted|blocked|limited)/i,
  /action\s+blocked/i,
  /(?:^|[^\d])(?:429|463|475)(?:$|[^\d])/,
];

/**
 * mcp-group-admin.LIMITS.6 — detects WhatsApp rate / "too many" / 429 / 463 / 475 / rate-overlimit / resource-limit
 * error messages that should trip the 24-hour account-wide circuit breaker.
 */
export function isRateLimitErrorText(text: unknown): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(text));
}

// ─── Target hashing (privacy: never persist raw WhatsApp JIDs) ──────────

/** SHA-256 first 16 hex chars of a group/community JID, or "" when empty. */
export async function hashTargetId(targetId: unknown): Promise<string> {
  if (typeof targetId !== "string") return "";
  const trimmed = targetId.trim().toLowerCase();
  if (!trimmed) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(trimmed));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function isValidTargetHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
}

// ─── Limits config merging & custom cap clamping ────────────────────────

function posInt(value: unknown, fallback: number, min = 1, max = 100_000): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function mergeTierLimits(
  base: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">,
  raw: unknown,
): Omit<EffectiveGroupAdminLimits, "circuitBreakerMs"> {
  if (!raw || typeof raw !== "object") return { ...base };
  const r = raw as Record<string, any>;
  const addMin = posInt(r.add_members?.minSpacingSec, base.add_members.minSpacingSec, 15, 3600);
  const addMax = Math.max(addMin, posInt(r.add_members?.maxSpacingSec, base.add_members.maxSpacingSec, addMin, 3600));
  const appMin = posInt(r.approve_join_requests?.minPauseSec, base.approve_join_requests.minPauseSec, 2, 600);
  const appMax = Math.max(appMin, posInt(r.approve_join_requests?.maxPauseSec, base.approve_join_requests.maxPauseSec, appMin, 600));
  return {
    create: {
      daily: posInt(r.create?.daily, base.create.daily),
      minGapSec: posInt(r.create?.minGapSec, base.create.minGapSec, 180, 86_400),
    },
    add_members: {
      daily: posInt(r.add_members?.daily, base.add_members.daily),
      maxPerCall: posInt(r.add_members?.maxPerCall, base.add_members.maxPerCall, 1, 5),
      minSpacingSec: addMin,
      maxSpacingSec: addMax,
    },
    remove_members: { daily: posInt(r.remove_members?.daily, base.remove_members.daily) },
    promote_demote: { daily: posInt(r.promote_demote?.daily, base.promote_demote.daily) },
    approve_join_requests: {
      daily: posInt(r.approve_join_requests?.daily, base.approve_join_requests.daily),
      maxBatchSize: posInt(r.approve_join_requests?.maxBatchSize, base.approve_join_requests.maxBatchSize, 1, 10),
      minPauseSec: appMin,
      maxPauseSec: appMax,
    },
    meta_settings: { dailyPerGroup: posInt(r.meta_settings?.dailyPerGroup, base.meta_settings.dailyPerGroup) },
    reset_invite_link: { dailyPerGroup: posInt(r.reset_invite_link?.dailyPerGroup, base.reset_invite_link.dailyPerGroup) },
  };
}

/** mcp-group-admin.FLAG.2 — merges an optional remote config override over bundled defaults safely. */
export function resolveLimitsConfig(configOverride?: unknown): GroupAdminLimitsConfig {
  if (!configOverride || typeof configOverride !== "object") {
    return {
      safe: mergeTierLimits(DEFAULT_GROUP_ADMIN_LIMITS.safe, null),
      balanced: mergeTierLimits(DEFAULT_GROUP_ADMIN_LIMITS.balanced, null),
      hardCeiling: mergeTierLimits(DEFAULT_GROUP_ADMIN_LIMITS.hardCeiling, null),
      circuitBreakerMs: DEFAULT_GROUP_ADMIN_LIMITS.circuitBreakerMs,
    };
  }
  const o = configOverride as Record<string, unknown>;
  const hardCeiling = mergeTierLimits(DEFAULT_GROUP_ADMIN_LIMITS.hardCeiling, o.hardCeiling);
  const safe = clampTierToCeiling(mergeTierLimits(DEFAULT_GROUP_ADMIN_LIMITS.safe, o.safe), hardCeiling);
  const balanced = clampTierToCeiling(mergeTierLimits(DEFAULT_GROUP_ADMIN_LIMITS.balanced, o.balanced), hardCeiling);
  const circuitBreakerMs = posInt(o.circuitBreakerMs, DEFAULT_GROUP_ADMIN_LIMITS.circuitBreakerMs, MIN_CIRCUIT_BREAKER_MS, 7 * 24 * 3600 * 1000);
  return { safe, balanced, hardCeiling, circuitBreakerMs };
}

function clampTierToCeiling(
  tier: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">,
  ceiling: Omit<EffectiveGroupAdminLimits, "circuitBreakerMs">,
): Omit<EffectiveGroupAdminLimits, "circuitBreakerMs"> {
  const addMin = Math.max(ceiling.add_members.minSpacingSec, tier.add_members.minSpacingSec);
  const addMax = Math.max(addMin, tier.add_members.maxSpacingSec);
  const appMin = Math.max(ceiling.approve_join_requests.minPauseSec, tier.approve_join_requests.minPauseSec);
  const appMax = Math.max(appMin, tier.approve_join_requests.maxPauseSec);
  return {
    create: {
      daily: Math.min(ceiling.create.daily, Math.max(1, tier.create.daily)),
      minGapSec: Math.max(ceiling.create.minGapSec, tier.create.minGapSec),
    },
    add_members: {
      daily: Math.min(ceiling.add_members.daily, Math.max(1, tier.add_members.daily)),
      maxPerCall: Math.min(ceiling.add_members.maxPerCall, Math.max(1, tier.add_members.maxPerCall)),
      minSpacingSec: addMin,
      maxSpacingSec: addMax,
    },
    remove_members: { daily: Math.min(ceiling.remove_members.daily, Math.max(1, tier.remove_members.daily)) },
    promote_demote: { daily: Math.min(ceiling.promote_demote.daily, Math.max(1, tier.promote_demote.daily)) },
    approve_join_requests: {
      daily: Math.min(ceiling.approve_join_requests.daily, Math.max(1, tier.approve_join_requests.daily)),
      maxBatchSize: Math.min(ceiling.approve_join_requests.maxBatchSize, Math.max(1, tier.approve_join_requests.maxBatchSize)),
      minPauseSec: appMin,
      maxPauseSec: appMax,
    },
    meta_settings: { dailyPerGroup: Math.min(ceiling.meta_settings.dailyPerGroup, Math.max(1, tier.meta_settings.dailyPerGroup)) },
    reset_invite_link: { dailyPerGroup: Math.min(ceiling.reset_invite_link.dailyPerGroup, Math.max(1, tier.reset_invite_link.dailyPerGroup)) },
  };
}

function extractNumber(raw: unknown, nestedKey?: string): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (nestedKey && raw && typeof raw === "object") {
    const v = (raw as Record<string, unknown>)[nestedKey];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function extractNestedNumber(raw: unknown, nestedKey: string): number | undefined {
  if (raw && typeof raw === "object") {
    const v = (raw as Record<string, unknown>)[nestedKey];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/**
 * mcp-group-admin.LIMITS.1 — sanitizes and clamps custom caps to [1, hardCeiling] server-side.
 * Accepts flat snake_case (`{ create: 8 }`), nested (`{ create: { daily: 8, minGapSec: 200 } }`),
 * or kext Settings UI camelCase (`{ createPerDay: 8, createMinGapSec: 200, addMembersPerDay: 40, ... }`).
 */
export function sanitizeCustomCaps(raw: unknown, config: GroupAdminLimitsConfig): GroupAdminCustomCaps | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const c = config.hardCeiling;
  const clampDaily = (val: number | undefined, max: number): number | undefined =>
    val === undefined ? undefined : Math.min(max, Math.max(1, Math.floor(val)));

  const out: GroupAdminCustomCaps = {};
  const create = clampDaily(extractNumber(r.create, "daily") ?? extractNumber(r.createPerDay), c.create.daily);
  if (create !== undefined) out.create = create;

  const createGapRaw = extractNumber(r.createMinGapSec) ?? extractNestedNumber(r.create, "minGapSec");
  if (createGapRaw !== undefined) out.createMinGapSec = Math.max(c.create.minGapSec, Math.floor(createGapRaw));

  const addMembers = clampDaily(extractNumber(r.add_members, "daily") ?? extractNumber(r.addMembersPerDay), c.add_members.daily);
  if (addMembers !== undefined) out.add_members = addMembers;

  const addMinRaw =
    extractNumber(r.addMembersMinSpacingSec) ??
    extractNumber(r.addMemberSpacingMinSec) ??
    extractNestedNumber(r.add_members, "minSpacingSec");
  if (addMinRaw !== undefined) out.addMembersMinSpacingSec = Math.max(c.add_members.minSpacingSec, Math.floor(addMinRaw));

  const addMaxRaw =
    extractNumber(r.addMembersMaxSpacingSec) ??
    extractNumber(r.addMemberSpacingMaxSec) ??
    extractNestedNumber(r.add_members, "maxSpacingSec");
  if (addMaxRaw !== undefined) {
    const floor = out.addMembersMinSpacingSec ?? c.add_members.minSpacingSec;
    out.addMembersMaxSpacingSec = Math.max(floor, Math.floor(addMaxRaw));
  }

  const removeMembers = clampDaily(
    extractNumber(r.remove_members, "daily") ?? extractNumber(r.removeMembersPerDay),
    c.remove_members.daily,
  );
  if (removeMembers !== undefined) out.remove_members = removeMembers;

  const promoteDemote = clampDaily(
    extractNumber(r.promote_demote, "daily") ?? extractNumber(r.promoteDemotePerDay),
    c.promote_demote.daily,
  );
  if (promoteDemote !== undefined) out.promote_demote = promoteDemote;

  const approveJoin = clampDaily(
    extractNumber(r.approve_join_requests, "daily") ?? extractNumber(r.approveJoinRequestsPerDay),
    c.approve_join_requests.daily,
  );
  if (approveJoin !== undefined) out.approve_join_requests = approveJoin;

  const metaSettings = clampDaily(
    extractNumber(r.meta_settings, "dailyPerGroup") ??
      extractNestedNumber(r.meta_settings, "daily") ??
      extractNumber(r.metaSettingsPerGroupPerDay),
    c.meta_settings.dailyPerGroup,
  );
  if (metaSettings !== undefined) out.meta_settings = metaSettings;

  const resetInvite = clampDaily(
    extractNumber(r.reset_invite_link, "dailyPerGroup") ??
      extractNestedNumber(r.reset_invite_link, "daily") ??
      extractNumber(r.resetInviteLinkPerGroupPerDay),
    c.reset_invite_link.dailyPerGroup,
  );
  if (resetInvite !== undefined) out.reset_invite_link = resetInvite;

  return Object.keys(out).length > 0 ? out : null;
}

export function effectiveLimitsFor(
  level: GroupAdminRiskLevel,
  custom: GroupAdminCustomCaps | null,
  config: GroupAdminLimitsConfig,
): EffectiveGroupAdminLimits {
  if (level === "balanced") {
    return { ...config.balanced, circuitBreakerMs: config.circuitBreakerMs };
  }
  if (level === "custom") {
    const clamped = sanitizeCustomCaps(custom, config);
    const s = config.safe;
    const c = config.hardCeiling;
    const addMin = Math.max(c.add_members.minSpacingSec, clamped?.addMembersMinSpacingSec ?? s.add_members.minSpacingSec);
    const addMax = Math.max(addMin, clamped?.addMembersMaxSpacingSec ?? s.add_members.maxSpacingSec);
    return {
      create: {
        daily: Math.min(c.create.daily, Math.max(1, clamped?.create ?? s.create.daily)),
        minGapSec: Math.max(c.create.minGapSec, clamped?.createMinGapSec ?? s.create.minGapSec),
      },
      add_members: {
        daily: Math.min(c.add_members.daily, Math.max(1, clamped?.add_members ?? s.add_members.daily)),
        maxPerCall: c.add_members.maxPerCall,
        minSpacingSec: addMin,
        maxSpacingSec: addMax,
      },
      remove_members: {
        daily: Math.min(c.remove_members.daily, Math.max(1, clamped?.remove_members ?? s.remove_members.daily)),
      },
      promote_demote: {
        daily: Math.min(c.promote_demote.daily, Math.max(1, clamped?.promote_demote ?? s.promote_demote.daily)),
      },
      approve_join_requests: {
        daily: Math.min(c.approve_join_requests.daily, Math.max(1, clamped?.approve_join_requests ?? s.approve_join_requests.daily)),
        maxBatchSize: c.approve_join_requests.maxBatchSize,
        minPauseSec: s.approve_join_requests.minPauseSec,
        maxPauseSec: s.approve_join_requests.maxPauseSec,
      },
      meta_settings: {
        dailyPerGroup: Math.min(c.meta_settings.dailyPerGroup, Math.max(1, clamped?.meta_settings ?? s.meta_settings.dailyPerGroup)),
      },
      reset_invite_link: {
        dailyPerGroup: Math.min(c.reset_invite_link.dailyPerGroup, Math.max(1, clamped?.reset_invite_link ?? s.reset_invite_link.dailyPerGroup)),
      },
      circuitBreakerMs: config.circuitBreakerMs,
    };
  }
  return { ...config.safe, circuitBreakerMs: config.circuitBreakerMs };
}

export function isRiskLevel(value: unknown): value is GroupAdminRiskLevel {
  return typeof value === "string" && (GROUP_ADMIN_RISK_LEVELS as readonly string[]).includes(value);
}

// ─── SQLite Store ───────────────────────────────────────────────────────

const GROUP_ADMIN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS group_admin_event (
     id TEXT PRIMARY KEY,
     at INTEGER NOT NULL,
     bucket TEXT NOT NULL,
     target_hash TEXT NOT NULL,
     count INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS group_admin_event_at ON group_admin_event (at)`,
  `CREATE TABLE IF NOT EXISTS group_admin_state (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     level TEXT NOT NULL,
     custom_json TEXT,
     accepted_risk INTEGER NOT NULL DEFAULT 0,
     breaker_until INTEGER,
     breaker_reason TEXT,
     updated_at INTEGER NOT NULL
   )`,
];

interface StoredState {
  level: GroupAdminRiskLevel;
  custom: GroupAdminCustomCaps | null;
  acceptedRisk: boolean;
  breakerUntil: number | null;
  breakerReason: string | null;
  updatedAt: number | null;
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec} seconds`;
  if (sec < 3600) {
    const mins = Math.ceil(sec / 60);
    return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
  }
  const hours = Math.ceil(sec / 3600);
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

function bucketLabel(bucket: GroupAdminBucket): string {
  switch (bucket) {
    case "create":
      return "creating groups or communities";
    case "add_members":
      return "adding members";
    case "remove_members":
      return "removing members or leaving groups";
    case "promote_demote":
      return "promoting or demoting admins";
    case "approve_join_requests":
      return "handling join requests";
    case "meta_settings":
      return "changing group or community info and settings";
    case "reset_invite_link":
      return "resetting invite links";
  }
}

export class GroupAdminStore {
  constructor(private sql: SqlLike) {
    for (const stmt of GROUP_ADMIN_SCHEMA) sql.exec(stmt);
  }

  private readState(config: GroupAdminLimitsConfig): StoredState {
    const row = this.sql.exec(`SELECT * FROM group_admin_state WHERE id = 1`).toArray()[0];
    if (!row) {
      return { level: "safe", custom: null, acceptedRisk: false, breakerUntil: null, breakerReason: null, updatedAt: null };
    }
    const level: GroupAdminRiskLevel = isRiskLevel(row.level) ? row.level : "safe";
    let custom: GroupAdminCustomCaps | null = null;
    if (typeof row.custom_json === "string" && row.custom_json) {
      try {
        custom = sanitizeCustomCaps(JSON.parse(row.custom_json), config);
      } catch {
        custom = null;
      }
    }
    const breakerUntil = row.breaker_until === null || row.breaker_until === undefined ? null : Number(row.breaker_until);
    return {
      level,
      custom,
      acceptedRisk: Number(row.accepted_risk ?? 0) === 1,
      breakerUntil: Number.isFinite(breakerUntil) ? breakerUntil : null,
      breakerReason: typeof row.breaker_reason === "string" && row.breaker_reason ? row.breaker_reason : null,
      updatedAt: row.updated_at === null || row.updated_at === undefined ? null : Number(row.updated_at),
    };
  }

  private sumBucket(bucket: GroupAdminBucket, since: number, targetHash?: string): number {
    if (PER_GROUP_BUCKETS.has(bucket)) {
      const row = this.sql
        .exec(
          `SELECT COALESCE(SUM(count), 0) AS total FROM group_admin_event WHERE bucket = ? AND target_hash = ? AND at > ?`,
          bucket,
          targetHash ?? "",
          since,
        )
        .toArray()[0];
      return Number(row?.total ?? 0);
    }
    const row = this.sql
      .exec(`SELECT COALESCE(SUM(count), 0) AS total FROM group_admin_event WHERE bucket = ? AND at > ?`, bucket, since)
      .toArray()[0];
    return Number(row?.total ?? 0);
  }

  private lastEventAt(bucket: GroupAdminBucket, since: number): number | null {
    const row = this.sql
      .exec(`SELECT MAX(at) AS last_at FROM group_admin_event WHERE bucket = ? AND at > ?`, bucket, since)
      .toArray()[0];
    if (!row || row.last_at === null || row.last_at === undefined) return null;
    const n = Number(row.last_at);
    return Number.isFinite(n) ? n : null;
  }

  private retryAfterForRollingCap(bucket: GroupAdminBucket, since: number, now: number, needed: number, limit: number, targetHash?: string): number {
    const rows = PER_GROUP_BUCKETS.has(bucket)
      ? this.sql
          .exec(
            `SELECT at, count FROM group_admin_event WHERE bucket = ? AND target_hash = ? AND at > ? ORDER BY at ASC`,
            bucket,
            targetHash ?? "",
            since,
          )
          .toArray()
      : this.sql
          .exec(`SELECT at, count FROM group_admin_event WHERE bucket = ? AND at > ? ORDER BY at ASC`, bucket, since)
          .toArray();
    let total = rows.reduce((sum, r) => sum + Number(r.count ?? 0), 0);
    for (const r of rows) {
      total -= Number(r.count ?? 0);
      if (total + needed <= limit) {
        const at = Number(r.at);
        return Math.max(1, Math.ceil((at + ROLLING_WINDOW_MS - now) / 1000));
      }
    }
    return Math.ceil(ROLLING_WINDOW_MS / 1000);
  }

  private computeUsage(now: number, effective: EffectiveGroupAdminLimits, targetHash?: string) {
    const since = now - ROLLING_WINDOW_MS;
    const used = {
      create: this.sumBucket("create", since),
      add_members: this.sumBucket("add_members", since),
      remove_members: this.sumBucket("remove_members", since),
      promote_demote: this.sumBucket("promote_demote", since),
      approve_join_requests: this.sumBucket("approve_join_requests", since),
    };
    const remaining: GroupAdminRemaining = {
      create: Math.max(0, effective.create.daily - used.create),
      add_members: Math.max(0, effective.add_members.daily - used.add_members),
      remove_members: Math.max(0, effective.remove_members.daily - used.remove_members),
      promote_demote: Math.max(0, effective.promote_demote.daily - used.promote_demote),
      approve_join_requests: Math.max(0, effective.approve_join_requests.daily - used.approve_join_requests),
    };
    if (targetHash) {
      remaining.meta_settings = Math.max(0, effective.meta_settings.dailyPerGroup - this.sumBucket("meta_settings", since, targetHash));
      remaining.reset_invite_link = Math.max(0, effective.reset_invite_link.dailyPerGroup - this.sumBucket("reset_invite_link", since, targetHash));
    }
    return { used, remaining };
  }

  /**
   * mcp-group-admin.BUSINESS.1-2, LIMITS.1-6 — evaluates whether a group/community admin call may run.
   * Order: Business gate FIRST -> 24h circuit breaker -> read actions bypass mutation counters ->
   * level === 'off' -> per-call limit -> create min-gap -> rolling 24h cap (global or per-group).
   */
  check(input: GroupAdminCheckInput): GroupAdminCheckResult {
    // 1. Business gate FIRST (mcp-group-admin.BUSINESS.1-2)
    if (!input.isBusiness) {
      return {
        allowed: false,
        code: "business_required",
        message: GROUP_ADMIN_BUSINESS_MESSAGE,
        upgradeUrl: GROUP_ADMIN_UPGRADE_URL,
      };
    }

    const now = input.now ?? Date.now();
    const config = resolveLimitsConfig(input.configOverride);
    const state = this.readState(config);
    const effectiveLimits = effectiveLimitsFor(state.level, state.custom, config);

    // 2. 24-hour circuit breaker (mcp-group-admin.LIMITS.6)
    if (state.breakerUntil !== null && state.breakerUntil > now) {
      const retryAfterSec = Math.max(1, Math.ceil((state.breakerUntil - now) / 1000));
      const untilIso = new Date(state.breakerUntil).toISOString();
      return {
        allowed: false,
        code: "circuit_breaker",
        retryAfterSec,
        breakerUntil: state.breakerUntil,
        level: state.level,
        effectiveLimits,
        message: `Group and community admin actions are paused until ${untilIso} (${formatDuration(retryAfterSec)} remaining) because WhatsApp reported a rate limit. Please wait before trying again to protect your WhatsApp account.`,
      };
    }

    const targetHash = input.targetHash ?? "";
    const { remaining } = this.computeUsage(now, effectiveLimits, targetHash || undefined);

    // 3. Read-only admin actions (list_join_requests, get_invite_link) bypass mutation rate counters and level=off
    if (isGroupAdminReadAction(input.tool, input.action)) {
      return {
        allowed: true,
        level: state.level,
        effectiveLimits,
        remaining,
        breakerUntil: null,
      };
    }

    // 4. Risk level OFF refuses all admin writes (mcp-group-admin.LIMITS.1)
    if (state.level === "off") {
      return {
        allowed: false,
        code: "disabled",
        level: "off",
        effectiveLimits,
        message:
          "Group management is turned off for this WhatsApp account. Turn it on in Kaption Settings → AI Assistants → Messaging under \"Assistants can manage groups\".",
      };
    }

    const bucket = groupAdminBucket(input.tool, input.action);
    if (!bucket) {
      return {
        allowed: true,
        level: state.level,
        effectiveLimits,
        remaining,
        breakerUntil: null,
      };
    }

    const count = Math.max(1, Math.floor(Number.isFinite(input.count) ? (input.count as number) : 1));

    // 5. add_members maxPerCall <= 5 (mcp-group-admin.LIMITS.2)
    if (bucket === "add_members" && count > effectiveLimits.add_members.maxPerCall) {
      return {
        allowed: false,
        code: "per_call_limit",
        bucket,
        limit: effectiveLimits.add_members.maxPerCall,
        level: state.level,
        effectiveLimits,
        message: `You can add at most ${effectiveLimits.add_members.maxPerCall} members per call (requested ${count}). Split this into smaller batches or share the group invite link instead.`,
      };
    }

    const since = now - ROLLING_WINDOW_MS;

    // 6. create min-gap spacing (mcp-group-admin.LIMITS.2)
    if (bucket === "create") {
      const lastAt = this.lastEventAt("create", since);
      const minGapMs = effectiveLimits.create.minGapSec * 1000;
      if (lastAt !== null && now - lastAt < minGapMs) {
        const retryAfterSec = Math.max(1, Math.ceil((lastAt + minGapMs - now) / 1000));
        return {
          allowed: false,
          code: "min_gap",
          bucket,
          retryAfterSec,
          level: state.level,
          effectiveLimits,
          message: `Please wait ${formatDuration(retryAfterSec)} before creating another group or community (minimum ${Math.round(effectiveLimits.create.minGapSec / 60)} minutes between creations under the ${state.level} safety limit).`,
        };
      }
    }

    // 7. Rolling 24h caps (per-group or account-wide)
    if (PER_GROUP_BUCKETS.has(bucket)) {
      const used = this.sumBucket(bucket, since, targetHash);
      const limit = bucket === "meta_settings" ? effectiveLimits.meta_settings.dailyPerGroup : effectiveLimits.reset_invite_link.dailyPerGroup;
      if (used + count > limit) {
        const retryAfterSec = this.retryAfterForRollingCap(bucket, since, now, count, limit, targetHash);
        return {
          allowed: false,
          code: "per_group_daily_limit",
          bucket,
          used,
          limit,
          retryAfterSec,
          level: state.level,
          effectiveLimits,
          message: `Daily safety limit reached for ${bucketLabel(bucket)} on this group (${used}/${limit} in the last 24 hours under the ${state.level} limit). Try again in ${formatDuration(retryAfterSec)}.`,
        };
      }
    } else {
      const used = this.sumBucket(bucket, since);
      const limit =
        bucket === "create"
          ? effectiveLimits.create.daily
          : bucket === "add_members"
            ? effectiveLimits.add_members.daily
            : bucket === "remove_members"
              ? effectiveLimits.remove_members.daily
              : bucket === "promote_demote"
                ? effectiveLimits.promote_demote.daily
                : effectiveLimits.approve_join_requests.daily;
      if (used + count > limit) {
        const retryAfterSec = this.retryAfterForRollingCap(bucket, since, now, count, limit);
        return {
          allowed: false,
          code: "daily_limit",
          bucket,
          used,
          limit,
          retryAfterSec,
          level: state.level,
          effectiveLimits,
          message: `Daily safety limit reached for ${bucketLabel(bucket)} (${used}/${limit} in the last 24 hours under the ${state.level} limit). Try again in ${formatDuration(retryAfterSec)}.`,
        };
      }
    }

    return {
      allowed: true,
      level: state.level,
      effectiveLimits,
      remaining,
      breakerUntil: null,
    };
  }

  /**
   * Idempotent event insert by eventId (INSERT OR IGNORE), pruning events older than 48h.
   */
  record(input: GroupAdminRecordInput): { recorded: boolean; duplicate: boolean } {
    const bucket = groupAdminBucket(input.tool, input.action);
    if (!bucket) return { recorded: false, duplicate: false };
    const eventId = typeof input.eventId === "string" ? input.eventId.trim() : "";
    if (!eventId) return { recorded: false, duplicate: false };
    const now = input.now ?? Date.now();
    const count = Math.max(1, Math.floor(Number.isFinite(input.count) ? (input.count as number) : 1));
    const targetHash = input.targetHash ?? "";

    const exists = this.sql.exec(`SELECT 1 AS x FROM group_admin_event WHERE id = ?`, eventId).toArray().length > 0;
    if (exists) {
      this.prune(now);
      return { recorded: false, duplicate: true };
    }
    this.sql.exec(
      `INSERT OR IGNORE INTO group_admin_event (id, at, bucket, target_hash, count) VALUES (?, ?, ?, ?, ?)`,
      eventId,
      now,
      bucket,
      targetHash,
      count,
    );
    this.prune(now);
    return { recorded: true, duplicate: false };
  }

  /**
   * mcp-group-admin.LIMITS.6 — trips the account-wide 24h circuit breaker (never shortens an existing longer pause).
   */
  tripBreaker(input: { reason?: string; now?: number; durationMs?: number }): GroupAdminBreakerInfo {
    const now = input.now ?? Date.now();
    const durationMs = Math.max(
      MIN_CIRCUIT_BREAKER_MS,
      typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? Math.floor(input.durationMs) : MIN_CIRCUIT_BREAKER_MS,
    );
    const reason =
      typeof input.reason === "string" && input.reason.trim()
        ? input.reason.trim().slice(0, 128)
        : "whatsapp_rate_limit";
    const config = resolveLimitsConfig();
    const existing = this.readState(config);
    const breakerUntil = Math.max(existing.breakerUntil ?? 0, now + durationMs);

    this.sql.exec(
      `INSERT INTO group_admin_state (id, level, custom_json, accepted_risk, breaker_until, breaker_reason, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         breaker_until = excluded.breaker_until,
         breaker_reason = excluded.breaker_reason,
         updated_at = excluded.updated_at`,
      existing.level,
      existing.custom ? JSON.stringify(existing.custom) : null,
      existing.acceptedRisk ? 1 : 0,
      breakerUntil,
      reason,
      now,
    );

    return {
      breakerUntil,
      breakerReason: reason,
      retryAfterSec: Math.max(1, Math.ceil((breakerUntil - now) / 1000)),
    };
  }

  /** Returns current risk level, clamped limits, breaker status, and rolling 24h usage/remaining. */
  getState(now = Date.now(), configOverride?: unknown): GroupAdminStateSnapshot {
    const config = resolveLimitsConfig(configOverride);
    const state = this.readState(config);
    const effectiveLimits = effectiveLimitsFor(state.level, state.custom, config);
    const breakerActive = state.breakerUntil !== null && state.breakerUntil > now;
    const { used, remaining } = this.computeUsage(now, effectiveLimits);
    return {
      level: state.level,
      custom: state.custom,
      acceptedRisk: state.acceptedRisk,
      breakerActive,
      breakerUntil: breakerActive ? state.breakerUntil : null,
      breakerReason: breakerActive ? state.breakerReason : null,
      retryAfterSec: breakerActive && state.breakerUntil ? Math.max(1, Math.ceil((state.breakerUntil - now) / 1000)) : 0,
      updatedAt: state.updatedAt,
      effectiveLimits,
      hardCeiling: config.hardCeiling,
      used,
      remaining,
    };
  }

  /**
   * Saves validated & server-clamped risk-level settings. Never clears an active circuit breaker.
   */
  saveSettings(input: {
    level: GroupAdminRiskLevel;
    custom?: unknown;
    acceptedRisk?: boolean;
    now?: number;
    configOverride?: unknown;
  }): GroupAdminStateSnapshot {
    if (!isRiskLevel(input.level)) {
      throw new Error(`Invalid group-admin risk level: ${String(input.level)}`);
    }
    const now = input.now ?? Date.now();
    const config = resolveLimitsConfig(input.configOverride);
    const existing = this.readState(config);
    const custom = input.custom === undefined ? existing.custom : sanitizeCustomCaps(input.custom, config);
    const acceptedRisk = input.acceptedRisk === true;

    this.sql.exec(
      `INSERT INTO group_admin_state (id, level, custom_json, accepted_risk, breaker_until, breaker_reason, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         level = excluded.level,
         custom_json = excluded.custom_json,
         accepted_risk = excluded.accepted_risk,
         updated_at = excluded.updated_at`,
      input.level,
      custom ? JSON.stringify(custom) : null,
      acceptedRisk ? 1 : 0,
      existing.breakerUntil,
      existing.breakerReason,
      now,
    );

    return this.getState(now, input.configOverride);
  }

  /** Prunes events older than 48h. */
  prune(now = Date.now()): void {
    this.sql.exec(`DELETE FROM group_admin_event WHERE at < ?`, now - EVENT_RETENTION_MS);
  }
}
