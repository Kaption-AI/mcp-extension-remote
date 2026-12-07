/**
 * api-mode.CALL.10, api-mode.CALL.5, api-mode.SCOPES.2-3 (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — the tools API apps
 * can call: the cloud MCP's own tools (parity), with the same per-account gates the MCP uses to list them, filtered by
 * the token's scopes and the app's tool list.
 */
import { MANAGE_TOOL_FEATURE, visibleManageTools, type ManageFeatures } from "./manage-kaption";
import { toolForListing, replyToVisible } from "./reply-to";
import { queryForListing, queryIncrementalVisible } from "./query-incremental";
import { sendLimitsVisible, toolForSendLimits } from "./send-limits";
import { toolForUnified, unifiedVisible } from "./unified-family";
import { CLOUD_TOOLS, zodToJsonSchema } from "./tools";
import { scopeFor, type Scope } from "./api-keys";

const CLOUD_TOOL_NAMES: ReadonlySet<string> = new Set(CLOUD_TOOLS.map((t) => t.name));

/** A tool the cloud MCP knows (for an app's tool list, api-mode.SCOPES.3). */
export function isApiToolName(name: string): boolean {
  return CLOUD_TOOL_NAMES.has(name);
}

/** api-mode.SCOPES.2 — the tool's own read-only annotation. */
export function isReadOnlyTool(name: string): boolean {
  return CLOUD_TOOLS.find((t) => t.name === name)?.annotations?.readOnlyHint === true;
}

/** api-mode.SCOPES.2 — the scope this tool needs. */
export const scopeNeeded = (name: string): Scope => scopeFor(name, isReadOnlyTool);

/**
 * api-mode.CALL.10 — does the account's MCP serve this tool now: every cloud tool, except a settings / Business Agent /
 * plans … tool its extension has not said it serves (mcp-manage-kaption.LIST.2), exactly as RelayMCP lists them.
 */
export function servedByAccount(name: string, features: ManageFeatures | null): boolean {
  if (!CLOUD_TOOL_NAMES.has(name)) return false;
  if (!MANAGE_TOOL_FEATURE[name]) return true;
  return visibleManageTools([features]).has(name);
}

export interface ApiToolListing {
  name: string;
  title: string | undefined;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  scope: Scope;
}

/** api-mode.CALL.5 — the tools this token may call: served by the account, inside its scopes and the app's tools. */
export function toolsForToken(features: ManageFeatures | null, scopes: Scope[], appTools: string[]): ApiToolListing[] {
  const replyOn = replyToVisible([features]);
  // mcp-query-incremental.LIST.1 — query's ids and recipe only while this account said so.
  const incrementalOn = queryIncrementalVisible([features]);
  const sendLimitsOn = sendLimitsVisible([features]);
  // unified-mcp.BRIDGE.3 — query's network and account while the account's desktop is connected in unified mode.
  const unifiedOn = unifiedVisible([features]);
  return CLOUD_TOOLS.filter((t) => servedByAccount(t.name, features))
    .filter((t) => scopes.includes(scopeNeeded(t.name)) && (appTools.length === 0 || appTools.includes(t.name)))
    .map((canonical) => {
      const t = toolForUnified(toolForSendLimits(toolForListing(queryForListing(canonical, incrementalOn), replyOn), sendLimitsOn), unifiedOn);
      return {
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: zodToJsonSchema(t.inputSchema),
        readOnly: t.annotations?.readOnlyHint === true,
        scope: scopeNeeded(t.name),
      };
    });
}
