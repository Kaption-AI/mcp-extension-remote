/**
 * mcp-reply-to.LIST.1-2 — send_message's reply_to (a WhatsApp quoted reply) is listed only while some connected
 * account said features.reply_to true (MCP_REPLY_TO_MESSAGE on, Kaption 0.99.28+); otherwise the two tools are listed
 * exactly as before. Spec: features/mcp/mcp-reply-to.feature.yaml in the kaptionai repo.
 *
 * Kept identical in the local hub (kaption-mcp src/replyTo.ts) and the cloud relay (kaption-mcp-remote src/reply-to.ts).
 */
import { z } from "zod";
import type { ToolDefinition } from "./tools";

/** The tools that take reply_to. */
export const REPLY_TO_TOOLS: readonly string[] = Object.freeze(["send_message", "manage_scheduled_messages"]);

/** mcp-reply-to.PARAM.1-2 — the parameter, as an assistant reads it. */
export const replyToSchema = z.string().min(1).max(300).optional().describe(
  'Reply to this message: the id of a message in conversation_id, as query returns it. It goes out as a WhatsApp quoted reply. Local create only for manage_scheduled_messages',
);

/** mcp-reply-to.LIST.1 — the sentence send_message's description carries while reply_to is listed. */
export const REPLY_TO_SENTENCE = " To reply to a specific message (WhatsApp's quoted reply), pass its id from query as reply_to; it must be a message in the same chat.";

/** Only booleans count; no account, or none that said true, hides it. */
export function replyToVisible(accounts: Array<{ reply_to?: boolean } | null | undefined>): boolean {
  return accounts.some((a) => a?.reply_to === true);
}

/** mcp-reply-to.LIST.1 — a tool as it is listed: without reply_to (and its sentence) unless `on`. */
export function toolForListing(tool: ToolDefinition, on: boolean): ToolDefinition {
  if (on || !REPLY_TO_TOOLS.includes(tool.name)) return tool;
  const schema = tool.inputSchema;
  const inputSchema = schema instanceof z.ZodObject && "reply_to" in schema.shape ? schema.omit({ reply_to: true }) : schema;
  return { ...tool, description: tool.description.replace(REPLY_TO_SENTENCE, ""), inputSchema };
}
