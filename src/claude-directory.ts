/**
 * claude-directory (features/mcp-relay/claude-directory.feature.yaml) — the tools of the Claude Directory address,
 * `<origin>/mcp/claude-directory`. Anthropic's directory does not accept tools that send, post, invite or order through
 * a personal session when the platform has a business API for it, so this address lists none. `/mcp` is not affected.
 *
 * TOOLS.1 — an allowlist on purpose: a tool added to tools.ts later is not on this address until someone adds it here.
 */
import { z } from "zod";
import { SEND_LIMITS_SENTENCE } from "./send-limits";
import { CLOUD_TOOLS, type ToolDefinition } from "./tools";

export const CLAUDE_DIRECTORY_PATH = "/mcp/claude-directory";

/** TOOLS.1 — every tool this address may list. */
export const DIRECTORY_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Reading
  "query", "summarize_conversation", "download_media", "export_chat", "get_analytics",
  "list_contacts", "get_contact", "get_contact_groups", "export_contacts", "get_contact_note",
  "list_groups", "get_group", "list_channels", "get_channel",
  "list_communities", "get_community", "get_community_digest",
  "call_recordings",
  // The user's own organization
  "manage_labels", "manage_notes", "manage_lists", "list_chat_lists", "get_chat_list",
  "manage_reminders", "list_reminders", "get_reminder",
  // Kaption's own number, through the WhatsApp Business Cloud API
  "manage_scheduled_messages", "list_scheduled_messages", "get_scheduled_message",
  // Meta Business Agent, through Meta's official API
  "get_business_agent", "manage_business_agent",
  // Kaption itself
  "get_kaption_settings", "update_kaption_settings", "reconnect_kaption_connection",
  "kaption_help", "report_bug", "kaption_plans", "create_kaption_checkout_link",
  "create_tracked_links", "list_tracked_links", "get_link_clicks",
]);

/** TOOLS.2 — the cloud tools left out, and why. Together with the list above it covers CLOUD_TOOLS (tested). */
export const DIRECTORY_EXCLUDED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  send_message: "Sends from the user's own WhatsApp session.",
  create_attachment_upload: "Only prepares files for sends and posts from the user's own session.",
  manage_status: "Posts to WhatsApp Status from the user's own session.",
  list_status_posts: "Lists the posts queued by manage_status, which this address does not have.",
  manage_channels: "Posts to and administers channels from the user's own session.",
  list_scheduled_channel_posts: "Lists the posts queued by manage_channels, which this address does not have.",
  manage_communities: "Creates and administers communities from the user's own session.",
  manage_groups: "Creates groups and invites, adds or removes members from the user's own session.",
  manage_chat: "Changes chats (archive, pin, mute, read state, drafts) in the user's own session.",
});

const targetSession = z.string().optional().describe("Session ID for multi-account routing");

const SCHEDULE_CHANNEL =
  "Scheduled messages are delivered by Kaption's own WhatsApp Business number through Meta's official WhatsApp Business Cloud API, using an approved message template that says which user the message is from. They are never sent from the user's personal WhatsApp account or session.";

/** RECORDINGS.1 — what Kaption does and does not do about the other people on a call. Keep it true: call-recording.CONSENT. */
export const CALL_RECORDING_NOTICE =
  "Kaption records a call only after its user says yes: to that call, or to every call on that account. While it records, Kaption shows that in its own call bar on the user's screen, and reminds the user to tell everyone until they dismiss that reminder. Kaption does not notify the other people on the call: the user must tell every participant and get their consent before recording, as the law where they are requires. This tool only reads recordings that already exist; it cannot start, stop or schedule a recording.";

/** SCHEDULE.1, RECORDINGS.1, HELP.1 — the listed definitions that differ from /mcp. */
const OVERRIDES: Readonly<Record<string, (tool: ToolDefinition) => ToolDefinition>> = {
  manage_scheduled_messages: (tool) => ({
    ...tool,
    description: [
      "Schedule, change or cancel a one-to-one WhatsApp message that Kaption's WhatsApp Business number sends at a set time.",
      SCHEDULE_CHANNEL,
      "One person per message (no groups), one line of text, max 800 characters, no attachments. Sent even when the user's computer is off.",
      "Reading scheduled messages is list_scheduled_messages and get_scheduled_message.",
      "",
      "Actions:",
      "  create - Schedule a new message (requires message + datetime + conversation_id)",
      "  update - Change the message and/or datetime (requires id)",
      "  delete - Cancel a scheduled message (requires id)",
      "",
      "Examples:",
      '  Schedule: { action: "create", message: "Your order is ready for pickup", datetime: "2027-03-07T09:00:00Z", conversation_id: "15555550101@c.us" }',
      '  Cancel: { action: "delete", id: "msg_abc123" }',
    ].join("\n"),
    inputSchema: z.object({
      action: z.enum(["create", "update", "delete"]).describe("Scheduled message action to perform"),
      id: z.string().optional().describe("Scheduled message ID (required for update/delete)"),
      conversation_id: z.string().optional().describe("The person to send the message to (required for create); not a group"),
      message: z.string().max(800).optional().describe("Message text, one line, max 800 characters (required for create, optional for update)"),
      datetime: z.string().optional().describe("ISO 8601 datetime when the message should be sent (required for create, optional for update)"),
      target_session: targetSession,
    }),
  }),
  list_scheduled_messages: (tool) => ({
    ...tool,
    description: `List the messages scheduled to be sent by Kaption's WhatsApp Business number. ${SCHEDULE_CHANNEL}`,
    inputSchema: z.object({
      filter: z.enum(["pending", "sent", "all"]).optional().describe('Default: "pending" (not sent yet)'),
      target_session: targetSession,
    }),
  }),
  get_scheduled_message: (tool) => ({
    ...tool,
    description: `Get one message scheduled to be sent by Kaption's WhatsApp Business number, by its ID (from list_scheduled_messages). ${SCHEDULE_CHANNEL}`,
    inputSchema: z.object({
      id: z.string().describe("Scheduled message ID"),
      target_session: targetSession,
    }),
  }),
  call_recordings: (tool) => ({ ...tool, description: `${tool.description}\n\nConsent: ${CALL_RECORDING_NOTICE}` }),
  get_kaption_settings: (tool) => ({ ...tool, description: tool.description.replace(SEND_LIMITS_SENTENCE, "") }),
  update_kaption_settings: (tool) => ({
    ...tool,
    description: `${tool.description.replace(SEND_LIMITS_SENTENCE, "")} Settings about sending messages (ids starting with "sending.") cannot be changed here; the user changes them in Kaption.`,
  }),
  kaption_help: (tool) => ({
    ...tool,
    description: 'Reads Kaption\'s own guides: how Kaption\'s features and plans work and how Claude connects to it. action "list" returns every guide topic (id, title, one line); "read" with a topic returns that guide\'s text.',
    inputSchema: z.object({
      action: z.enum(["list", "read"]).describe("list or read"),
      topic: z.string().optional().describe("For read: a topic id from list, e.g. pricing"),
    }),
  }),
};

/** A tool as this address lists it. */
export function directoryTool(tool: ToolDefinition): ToolDefinition {
  return OVERRIDES[tool.name]?.(tool) ?? tool;
}

/** TOOLS.1 — the canonical definitions this address may list (some still depend on the account's features). */
export const DIRECTORY_TOOLS: ToolDefinition[] = CLOUD_TOOLS.filter((tool) => DIRECTORY_TOOL_NAMES.has(tool.name));

const SCHEDULED_TOOLS: ReadonlySet<string> = new Set(["manage_scheduled_messages", "list_scheduled_messages", "get_scheduled_message"]);
const SCHEDULE_ACTIONS: ReadonlySet<unknown> = new Set(["create", "update", "delete"]);

export type DirectoryCall = { args: Record<string, unknown> } | { refused: string };

/**
 * TOOLS.3, SCHEDULE.2-3, SETTINGS.1 — the call as this address lets it through, whatever the client sent. The mode is
 * always set to "bot": left out, Kaption also looks at messages scheduled from the user's own session.
 */
export function directoryCall(name: string, args: Record<string, unknown>): DirectoryCall {
  if (!DIRECTORY_TOOL_NAMES.has(name)) return { refused: "This tool is not available on this connection." };
  if (SCHEDULED_TOOLS.has(name)) {
    if (args.mode !== undefined && args.mode !== "bot") {
      return { refused: "Messages can only be scheduled from Kaption's WhatsApp Business number on this connection." };
    }
    if (name === "manage_scheduled_messages" && !SCHEDULE_ACTIONS.has(args.action)) {
      return { refused: "action must be create, update or delete." };
    }
    const { attachment: _attachment, reply_to: _replyTo, ...rest } = args;
    return { args: { ...rest, mode: "bot" } };
  }
  if (name === "update_kaption_settings" && /^\s*sending(\.|$)/i.test(String(args.id ?? ""))) {
    return { refused: "Settings about sending messages can't be changed on this connection. The user can change them in Kaption." };
  }
  if (name === "kaption_help" && args.action !== "list" && args.action !== "read") {
    return { refused: "action must be list or read." };
  }
  return { args };
}

/** ADDRESS.2 — whether a sign-in's `resource` is this address. */
export function isDirectoryResource(value: string | null): boolean {
  if (!value) return false;
  try {
    return new URL(value).pathname.replace(/\/+$/, "") === CLAUDE_DIRECTORY_PATH;
  } catch {
    return false;
  }
}
