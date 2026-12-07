/**
 * unified-mcp.BRIDGE.3, 5 — the unified family: what the Kaption desktop's unified mode (native WhatsApp and the other
 * networks) adds to the extension MCP's tools. It is listed only while some connected session said
 * features.desktop_mcp_native true; otherwise every tool is listed exactly as before. Spec:
 * features/mcp/unified-mcp.feature.yaml and docs/architecture/unified-mcp.md in the kaptionai repo.
 *
 * Today the family is query's optional network and account. A call that uses them goes to the session that said the
 * feature; every other call routes as before (target_session, else the most recent session).
 *
 * Kept identical in the local hub (kaption-mcp src/unifiedFamily.ts) and the cloud relay
 * (kaption-mcp-remote src/unified-family.ts).
 */
import { z } from "zod";
import type { ToolDefinition } from "./tools";

/** The handshake features key a unified session reports. */
export const UNIFIED_FEATURE = "desktop_mcp_native";

/** unified-mcp.BRIDGE.3 — query's parameters in the family (the unified MCP's own wording). */
export const UNIFIED_QUERY_PARAMS = {
  network: z.string().min(1).max(40).optional().describe(
    "Only this network (whatsapp, telegram, slack, ...). Default: every network.",
  ),
  account: z.string().min(1).max(200).optional().describe(
    "Only this account of the network (its id from the unified client).",
  ),
};

/** unified-mcp.BRIDGE.3 — the line query's description gains while the family is listed. */
export const UNIFIED_QUERY_LINE =
  "\nKaption desktop's unified inbox: add network (whatsapp, telegram, slack, ...) or account to search one network or account; without them a search covers every connected one.";

/** Only booleans count; no session, or none that said true, hides the family. */
export function unifiedVisible(accounts: Array<{ desktop_mcp_native?: boolean } | null | undefined>): boolean {
  return accounts.some((a) => a?.desktop_mcp_native === true);
}

/** unified-mcp.BRIDGE.3 — query as it is listed with the family on; every other tool, and query off, unchanged. */
export function toolForUnified(tool: ToolDefinition, on: boolean): ToolDefinition {
  if (!on || tool.name !== "query") return tool;
  const schema = tool.inputSchema;
  if (!(schema instanceof z.ZodObject)) return tool;
  return { ...tool, description: `${tool.description}${UNIFIED_QUERY_LINE}`, inputSchema: schema.extend(UNIFIED_QUERY_PARAMS) };
}

/** unified-mcp.BRIDGE.5 — a call that uses the family (and so goes to the unified session). */
export function usesUnifiedFamily(tool: string, params: Record<string, unknown>): boolean {
  return tool === "query" && (params.network != null || params.account != null);
}
