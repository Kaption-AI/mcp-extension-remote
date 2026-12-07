/**
 * mcp-query-incremental.LIST.1-3 — query's incremental read (ids, the next_after cursor in after, and the sync recipe
 * in the description) is listed only while some connected account said features.query_incremental true
 * (MCP_QUERY_INCREMENTAL on); otherwise query is listed exactly as before. Spec:
 * kext/features/mcp/mcp-query-incremental.feature.yaml in the kaptionai repo.
 *
 * Kept identical in the local hub (kaption-mcp src/queryIncremental.ts) and the cloud relay
 * (kaption-mcp-remote src/query-incremental.ts).
 */
import { z } from "zod";
import { DEFAULT_FLAGS_URL, flagOn } from "./cards-flag";
import type { ToolDefinition } from "./tools";

/** The tool that takes ids. */
export const QUERY_INCREMENTAL_TOOL = "query";

/** mcp-query-incremental.LIST.1 — the description block listed while the incremental read is on. */
export const QUERY_INCREMENTAL_BLOCK = [
  "",
  "New messages across chats (incremental sync, one call, one credit):",
  '  { entity: "messages", ids: ["<chat id>", ...], after: "2026-12-06T09:00:00Z", limit: 1000 } returns the messages of those chats (or of a list: list: "<list name or id>"; ids and list together read both) since after, oldest first, each with chatId and a stable id. Pass the answer\'s next_after as after in the next call; has_more true means call again with it right away. chats_not_found names ids Kaption doesn\'t have.',
  '  Which chats changed: { entity: "conversations", ids: [...], after: "<last sync>" } lists only the chats with a message since then.',
].join("\n");

/** mcp-query-incremental.LIST.1 — `ids`, as an assistant reads it. */
export const queryIdsSchema = z.array(z.string().min(1).max(200)).min(1).max(100).optional().describe(
  'Chat ids (max 100). With entity "messages" and after (no query): the new messages of these chats in one call. With entity "conversations": only these chats. Combines with list/label (either one counts).',
);

/** mcp-query-incremental.LIST.1 — `after` while the incremental read is listed. */
export const QUERY_AFTER_INCREMENTAL =
  'Only messages (or, with entity "conversations", chats whose last message is) at or after this ISO 8601 datetime. Also takes next_after from a previous incremental read, which continues exactly after its last message.';

/** `after` as it was listed before (and still is while the incremental read is off). */
export const QUERY_AFTER_BEFORE = 'Return messages after this ISO 8601 datetime (e.g. "2026-03-01T12:00:00.000Z") for incremental sync';

/** Only booleans count; no account, or none that said true, hides it. */
export function queryIncrementalVisible(accounts: Array<{ query_incremental?: boolean } | null | undefined>): boolean {
  return accounts.some((a) => a?.query_incremental === true);
}

/**
 * mcp-query-incremental.LIST.1 — query as it is listed: without ids, the recipe and the cursor wording unless `on`.
 * Every other tool is returned as it is.
 */
export function queryForListing(tool: ToolDefinition, on: boolean): ToolDefinition {
  if (on || tool.name !== QUERY_INCREMENTAL_TOOL) return tool;
  const schema = tool.inputSchema;
  const inputSchema =
    schema instanceof z.ZodObject && "ids" in schema.shape
      ? schema.omit({ ids: true }).extend({ after: z.string().optional().describe(QUERY_AFTER_BEFORE) })
      : schema;
  return { ...tool, description: tool.description.replace(`\n${QUERY_INCREMENTAL_BLOCK}`, ""), inputSchema };
}

/** mcp-query-incremental.LIST.4 — the flag the flags worker serves per phone. */
export const QUERY_INCREMENTAL_FLAG = "MCP_QUERY_INCREMENTAL";
const QUERY_FLAG_TTL_MS = 5 * 60_000;
const queryFlagCache = new Map<string, { on: boolean; at: number }>();

/**
 * mcp-query-incremental.LIST.4 — MCP_QUERY_INCREMENTAL for one phone, asked of the flags worker (GET /active, version
 * 99.0.0) like MCP_APPS_CARDS. Used only for an account whose Kaption said query_incremental false: a Kaption that has the
 * incremental reads (older ones never send the key) but connected before its flags arrived. The relay variable
 * MCP_QUERY_INCREMENTAL="off" never asks (kill switch). A failure is off (a phone already answered keeps its answer);
 * answers are remembered 5 minutes.
 */
export async function queryIncrementalOnForPhone(
  env: { FLAGS_URL?: string; MCP_QUERY_INCREMENTAL?: string },
  phone: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<boolean> {
  if (String(env.MCP_QUERY_INCREMENTAL ?? "").trim().toLowerCase() === "off") return false;
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (!digits) return false;
  const hit = queryFlagCache.get(digits);
  if (hit && now - hit.at < QUERY_FLAG_TTL_MS) return hit.on;
  try {
    const base = (env.FLAGS_URL || DEFAULT_FLAGS_URL).replace(/\/+$/, "");
    const res = await fetchImpl(`${base}/active?app=KAPTION&version=99.0.0&phone=${encodeURIComponent(digits)}`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return hit?.on ?? false;
    const on = flagOn(await res.json(), QUERY_INCREMENTAL_FLAG);
    queryFlagCache.set(digits, { on, at: now });
    return on;
  } catch {
    return hit?.on ?? false;
  }
}

export function clearQueryIncrementalFlagCache(): void {
  queryFlagCache.clear();
}
