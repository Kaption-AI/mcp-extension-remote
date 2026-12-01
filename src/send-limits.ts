/**
 * mcp-manage-send-limits.FLAG.2 — while this account's extension said features.manage_send_limits true (Kaption with
 * MCP_MANAGE_SEND_LIMITS on), get_kaption_settings / update_kaption_settings also say, up front, that the sending
 * settings wait for the person's Confirm in Kaption. Otherwise the two tools are listed exactly as before (the
 * canonical text in tools.ts, a copy of kaptionai kext/scripts/mcp-manage-tools.json). Spec:
 * kext/features/mcp/mcp-manage-send-limits.feature.yaml in the kaptionai repo.
 *
 * Kept identical in the local hub (kaption-mcp src/sendLimits.ts) and the cloud relay (kaption-mcp-remote
 * src/send-limits.ts). Mirrors reply-to.ts, except the sentence is added (not removed) so the canonical text stays
 * the extension's.
 */
import type { ToolDefinition } from "./tools";

/** The tools whose description mentions the confirmation step. */
export const SEND_LIMITS_TOOLS: readonly string[] = Object.freeze(["get_kaption_settings", "update_kaption_settings"]);

/** mcp-manage-send-limits.FLAG.2 — the sentence the two descriptions carry while some account said so. */
export const SEND_LIMITS_SENTENCE = " Sending settings (sending.level, sending.non_contacts, sending.new_chats, sending.new_chats_caps, sending.new_chats_per_day, sending.new_chats_per_hour, sending.new_chats_per_chat) are never changed directly: a set returns pending_confirmation and the user must click Confirm in Kaption (WhatsApp Web or the desktop app) within 10 minutes. Tell the user to confirm it there, then read the setting again with get_kaption_settings to see the outcome. Never ask the user to bypass this.";

/** Only booleans count; no account, or none that said true, leaves the text as it was. */
export function sendLimitsVisible(accounts: Array<{ manage_send_limits?: boolean } | null | undefined>): boolean {
  return accounts.some((a) => a?.manage_send_limits === true);
}

/** mcp-manage-send-limits.FLAG.2 — a tool as it is listed: with the sentence only when `on`. */
export function toolForSendLimits(tool: ToolDefinition, on: boolean): ToolDefinition {
  if (!on || !SEND_LIMITS_TOOLS.includes(tool.name)) return tool;
  return { ...tool, description: tool.description + SEND_LIMITS_SENTENCE };
}
