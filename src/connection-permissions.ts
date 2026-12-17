/**
 * mcp-connection-permissions (kaptionai repo: features/mcp/mcp-connection-permissions.feature.yaml) — the relay's
 * side of per-assistant permissions.
 *
 * - RELAY.1 — every forwarded call carries `kaption.connection = { id, level?, masking?, lists?, hideLists? }` (the
 *   session's OAuth grant id, and the grant's permission choice when it holds one). Built here, never from tool args.
 * - RELAY.2-3 — the consent page's choice is stored with the grant (metadata.permissions / metadata.hideLists).
 * - RELAY.5 — a double-check against the level stored with the grant, with the one tagged tool list
 *   (connection-permissions-tools.json, vendored from kaption-core/fixtures/mcp, TOOLS.4). The computer stays the
 *   authority.
 * - RELAY.6 — Kaption can set or clear the level stored with a grant (a KV override; grant metadata can't change).
 * - V2.4 — with MCP_PERMISSIONS_V2 on for the account (its extension reports features.permissions_v2 true), masking
 *   is off by default: the consent page starts with it off (V2.4-1) and a missing masking reads as off (V2.4-2).
 *   Every `v2` argument defaults to false: today's behavior, unchanged.
 */
import tools from "./connection-permissions-tools.json";

export type PermissionLevel = "read" | "organize" | "full";
export type ToolClass = "read" | "organize" | "send";

/** mcp-connection-permissions.BOUNDARY.1 — the tool-error code of a permission refusal. */
export const PERMISSION_REFUSAL_CODE = -32004;
/** mcp-connection-permissions.RELAY.3 — at most this many Lists are stored with a grant. */
export const MAX_LISTS = 50;

const LEVELS: readonly PermissionLevel[] = ["read", "organize", "full"];
const RANK: Record<ToolClass, number> = { read: 0, organize: 1, send: 2 };
const LEVEL_RANK: Record<PermissionLevel, number> = { read: 0, organize: 1, full: 2 };

/** The permission choice stored with a grant (Business). */
export interface GrantPermissions {
  level: PermissionLevel;
  masking: boolean;
  lists?: string[];
}

/** mcp-connection-permissions.RELAY.1 — what rides beside a call as kaption.connection. */
export interface ConnectionStamp {
  id: string;
  level?: PermissionLevel;
  masking?: boolean;
  lists?: string[];
  hideLists?: string[];
}

/** The override Kaption sets (RELAY.6): a new choice, or cleared (the grant's own choice no longer applies). */
export type PermissionOverride = GrantPermissions | { cleared: true };

interface ToolEntry {
  class: ToolClass;
  cap: string;
}
interface ToolSwitch {
  by: string;
  values: Record<string, ToolEntry>;
  default?: ToolEntry;
}
const TOOLS = (tools as unknown as { tools: Record<string, ToolEntry | ToolSwitch> }).tools;

function listOfIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((v): v is string => typeof v === "string" && /^[^\s]{1,128}$/.test(v));
  return [...new Set(ids)].slice(0, MAX_LISTS);
}

/**
 * A stored or posted level choice, read defensively; null when it isn't one. A missing masking reads as on, or as off
 * with v2 (mcp-connection-permissions.V2.4-2).
 */
export function parsePermissions(raw: unknown, v2 = false): GrantPermissions | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (!LEVELS.includes(v.level as PermissionLevel)) return null;
  const lists = listOfIds(v.lists);
  return { level: v.level as PermissionLevel, masking: v2 ? v.masking === true : v.masking !== false, ...(lists && lists.length ? { lists } : {}) };
}

/** RELAY.3 — Lists hidden from every assistant (Free and Pro), read defensively. */
export function parseHideLists(raw: unknown): string[] | null {
  const ids = listOfIds(raw);
  return ids && ids.length ? ids : null;
}

/** mcp-connection-permissions.RULE.6 — the consent page's starting choice (v2 off). */
export const DEFAULT_PERMISSIONS: GrantPermissions = { level: "organize", masking: true };
/** mcp-connection-permissions.V2.4 — the starting choice with v2 on: masking off by default. */
export const DEFAULT_PERMISSIONS_V2: GrantPermissions = { level: "organize", masking: false };

/** mcp-connection-permissions.RULE.6, V2.4 — the starting choice for an account with v2 on or off. */
export function defaultPermissions(v2 = false): GrantPermissions {
  return v2 ? DEFAULT_PERMISSIONS_V2 : DEFAULT_PERMISSIONS;
}

/** mcp-connection-permissions.TOOLS.1-2 — a method's class (with its action or entity), or null: untagged. */
export function toolClass(method: string, params: Record<string, unknown> | null | undefined): ToolEntry | null {
  const entry = Object.prototype.hasOwnProperty.call(TOOLS, method) ? TOOLS[method] : undefined;
  if (!entry) return null;
  if ("class" in entry) return entry;
  const key = params?.[entry.by];
  if (typeof key === "string" && Object.prototype.hasOwnProperty.call(entry.values, key)) return entry.values[key];
  return entry.default ?? null;
}

/** Number of tools in the vendored list (TOOLS.3-4 test). */
export function toolCount(): number {
  return Object.keys(TOOLS).length;
}

const WHY: Record<PermissionLevel, string> = {
  read: "it can only read, search and summarize (Read only)",
  organize: "it can read and organize (labels, Lists, notes, reminders, drafts), but not send or schedule (Read + organize)",
  full: "this action isn't on the list of actions Kaption allows for this assistant",
};
const INSTEAD: Record<PermissionLevel, string[]> = {
  read: ["query", "summarize_conversation"],
  organize: ["query", "summarize_conversation", "manage_chat (set_draft)"],
  full: ["query", "summarize_conversation"],
};

/**
 * mcp-connection-permissions.RELAY.5 — the refusal text when the stored level doesn't allow this call, or null. An
 * untagged tool is refused only when a level is stored (TOOLS.2).
 */
export function relayRefusal(
  level: PermissionLevel | undefined,
  tool: string,
  method: string,
  params: Record<string, unknown> | null | undefined,
): string | null {
  if (!level) return null;
  const entry = toolClass(method, params) ?? toolClass(tool, params);
  if (entry && RANK[entry.class] <= LEVEL_RANK[level]) return null;
  const why = entry ? WHY[level] : WHY.full;
  return JSON.stringify({
    stopped: tool,
    why: `The owner of this WhatsApp number limited this assistant in Kaption: ${why}. Only the owner can change it, in Kaption → AI Connectors → Connections.`,
    can_do_instead: INSTEAD[level],
    ...(entry?.class === "send" ? { sending: "Needs Full access, set by the owner in Kaption." } : {}),
  });
}

/** mcp-connection-permissions.RELAY.6 — the KV key of the override Kaption set for one grant. */
export function overrideKey(userId: string, grantId: string): string {
  return `connperm:${userId}:${grantId}`;
}

export function parseOverride(raw: unknown, v2 = false): PermissionOverride | null {
  if (raw && typeof raw === "object" && (raw as { cleared?: unknown }).cleared === true) return { cleared: true };
  return parsePermissions(raw, v2);
}

/** The grant's metadata choice and Kaption's override → the stamp (RELAY.1, RELAY.4, RELAY.6; V2.4-2 with v2). */
export function stampOf(grantId: string, metadata: unknown, override: PermissionOverride | null, v2 = false): ConnectionStamp {
  const stamp: ConnectionStamp = { id: grantId };
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
  const hide = parseHideLists(meta.hideLists);
  if (hide) stamp.hideLists = hide;
  const choice = override ? ("cleared" in override ? null : override) : parsePermissions(meta.permissions, v2);
  if (choice) {
    stamp.level = choice.level;
    stamp.masking = choice.masking;
    if (choice.lists?.length) stamp.lists = choice.lists;
  }
  return stamp;
}

type Kv = Pick<KVNamespace, "get" | "put">;

/** mcp-connection-permissions.RELAY.1 — this session's stamp, from the grant record and Kaption's override. */
export async function connectionStamp(kv: Kv, accountRef: string, grantId: string, v2 = false): Promise<ConnectionStamp> {
  const [grant, override] = await Promise.all([
    kv.get(`grant:${accountRef}:${grantId}`, "json").catch(() => null) as Promise<{ metadata?: unknown } | null>,
    kv.get(overrideKey(accountRef, grantId), "json").catch(() => null),
  ]);
  return stampOf(grantId, grant?.metadata, parseOverride(override, v2), v2);
}

/** mcp-connection-permissions.RELAY.6 — stores Kaption's override for one grant (kept a year). */
export async function setOverride(kv: Kv, userId: string, grantId: string, value: PermissionOverride): Promise<void> {
  await kv.put(overrideKey(userId, grantId), JSON.stringify(value), { expirationTtl: 400 * 86_400 });
}

/**
 * mcp-connection-permissions.RELAY.2-3 — what the consent page stores in the grant's metadata for this account's plan.
 * Business (and its trial): the level choice (defaults RULE.6); Free and Pro: the Lists to hide; an unknown plan:
 * nothing (the connection keeps today's access). With v2, a posted choice without masking stores masking off (V2.4-2).
 */
export function consentMetadata(business: boolean | null, body: unknown, v2 = false): Record<string, unknown> {
  if (business === null || !body || typeof body !== "object") return {};
  const v = body as Record<string, unknown>;
  if (business) {
    const choice = v.permissions === undefined ? null : parsePermissions(v.permissions, v2);
    return choice ? { permissions: choice } : {};
  }
  const hide = parseHideLists(v.hideLists);
  return hide ? { hideLists: hide } : {};
}

/** mcp-connection-permissions.PLAN.1 — the ledger plan's tier says Business (its 7-day trial reads business too). */
export function tierIsBusiness(tier: string | null | undefined): boolean | null {
  if (!tier) return null;
  return tier === "business" || tier === "business_agent";
}

/** The Lists of an extension's manage_lists list answer, read defensively. */
export function listsOf(answer: unknown): Array<{ id: string; name: string }> {
  const raw = (answer as { lists?: unknown } | null)?.lists;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((l): l is { id: unknown; name: unknown } => !!l && typeof l === "object")
    .map((l) => ({ id: String(l.id ?? ""), name: String(l.name ?? "").slice(0, 60) }))
    .filter((l) => l.id && l.name && /^[^\s]{1,128}$/.test(l.id))
    .slice(0, MAX_LISTS);
}
