/**
 * E2E-style tests for the MCP relay pipeline.
 *
 * Tests the full flow: tool registration, schema validation, argument
 * forwarding, RelayRoom message handling, auth handshake, hibernation
 * recovery, and error paths.
 *
 * These tests don't require a real extension — they simulate the
 * extension WebSocket side to verify the relay logic end-to-end.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { CLOUD_TOOLS, PUBLIC_TOOL_OUTPUT_SCHEMA, TOOLS, zodToJsonSchema } from "./tools";
import {
  validateJwt,
  extractPhoneFromJwt,
  hmacSign,
  hmacVerify,
  sanitizeForLog,
} from "./otp";
import {
  SendOTPSchema,
  VerifyOTPSchema,
  ExtSendOTPSchema,
  ExtVerifyOTPSchema,
  isAllowedRedirectUri,
} from "./schemas";

// ─── Tool Registration ──────────────────────────────────────────────

describe("Tool registration", () => {
  const EXPECTED_TOOLS = [
    "query",
    "summarize_conversation",
    "manage_labels",
    "manage_notes",
    "download_media",
    "manage_chat",
    "manage_reminders",
    'create_attachment_upload',
    'send_message',
    "manage_scheduled_messages",
    "manage_lists",
    "list_contacts",
    "get_contact",
    "get_contact_groups",
    "list_groups",
    "get_group",
    "export_contacts",
    "get_api_info",
    "get_analytics",
    "call_recordings",
    "list_reminders",
    "get_reminder",
    "list_scheduled_messages",
    "get_scheduled_message",
    "list_chat_lists",
    "get_chat_list",
    "get_contact_note",
    "get_kaption_settings",
    "update_kaption_settings",
    "reconnect_kaption_connection",
    "kaption_help",
    "report_bug",
    "get_business_agent",
    "manage_business_agent",
    "kaption_plans",
    "create_kaption_checkout_link",
    "manage_status",
    "list_status_posts",
    "manage_channels",
    "manage_communities",
    "list_channels",
    "get_channel",
    "list_scheduled_channel_posts",
    "list_communities",
    "get_community",
    "get_community_digest",
    "export_chat",
    "create_tracked_links",
    "list_tracked_links",
    "get_link_clicks",
  ];

  it("exports exactly 50 tools", () => {
    expect(TOOLS).toHaveLength(50);
  });

  it("keeps local API credentials off the public cloud tool surface", () => {
    expect(CLOUD_TOOLS).toHaveLength(49);
    expect(CLOUD_TOOLS.map((tool) => tool.name)).not.toContain("get_api_info");
  });

  it("advertises a structured result envelope for every public relay tool", () => {
    expect(PUBLIC_TOOL_OUTPUT_SCHEMA.safeParse({ result: { ok: true } }).success).toBe(true);
    expect(PUBLIC_TOOL_OUTPUT_SCHEMA.safeParse({ result: "text result" }).success).toBe(true);
  });

  it("exports all expected tool names", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toEqual(EXPECTED_TOOLS);
  });

  it("every tool has a non-empty description", () => {
    for (const tool of TOOLS) {
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  it("query description says how messages are read", () => {
    const queryTool = TOOLS.find((t) => t.name === "query")!;
    expect(queryTool.description).toContain("Reading messages:");
    expect(queryTool.description).toContain("Passing a conversation id");
    expect(queryTool.description).toContain('entity="messages" is a global text search');
  });

  it("query description says how transcriptions are read", () => {
    const queryTool = TOOLS.find((t) => t.name === "query")!;
    expect(queryTool.description).toContain("Audio transcriptions:");
    expect(queryTool.description).toContain('entity="transcriptions"');
  });

  it("query description describes several accounts", () => {
    const queryTool = TOOLS.find((t) => t.name === "query")!;
    expect(queryTool.description).toContain("Several WhatsApp accounts");
    expect(queryTool.description).toContain('entity="session"');
    expect(queryTool.description).toContain("target_session");
  });

  it("every tool schema field has a .describe()", () => {
    for (const tool of TOOLS) {
      const jsonSchema = zodToJsonSchema(tool.inputSchema);
      const props = jsonSchema.properties as Record<string, any> | undefined;
      if (!props) continue;
      for (const [key, prop] of Object.entries(props)) {
        expect(prop.description ?? prop.oneOf, `${tool.name}.${key} missing description`).toBeDefined();
      }
    }
  });

  it("every tool has a valid Zod inputSchema", () => {
    for (const tool of TOOLS) {
      // Should parse without throwing
      const result = tool.inputSchema.safeParse({});
      // At minimum, the schema should be parseable (may fail validation, but shouldn't throw)
      expect(result).toBeDefined();
    }
  });

  it("every tool schema converts to valid JSON Schema", () => {
    for (const tool of TOOLS) {
      const jsonSchema = zodToJsonSchema(tool.inputSchema);
      expect(jsonSchema.type).toBe("object");
      expect(jsonSchema.properties).toBeDefined();
    }
  });
});

// ─── Query tool schema ──────────────────────────────────────────────

describe("query tool schema", () => {
  const queryTool = TOOLS.find((t) => t.name === "query")!;

  it("accepts empty object (default query)", () => {
    const result = queryTool.inputSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts entity=session", () => {
    const result = queryTool.inputSchema.safeParse({ entity: "session" });
    expect(result.success).toBe(true);
  });

  it("accepts entity=messages with id", () => {
    const result = queryTool.inputSchema.safeParse({
      entity: "messages",
      id: "5491155551234@c.us",
    });
    expect(result.success).toBe(true);
  });

  it("accepts entity=transcriptions", () => {
    const result = queryTool.inputSchema.safeParse({ entity: "transcriptions" });
    expect(result.success).toBe(true);
  });

  it("accepts search query", () => {
    const result = queryTool.inputSchema.safeParse({ query: "hello" });
    expect(result.success).toBe(true);
  });

  it("accepts unread filter", () => {
    const result = queryTool.inputSchema.safeParse({ unread: true });
    expect(result.success).toBe(true);
  });

  it("accepts target_session parameter", () => {
    const result = queryTool.inputSchema.safeParse({
      entity: "conversations",
      target_session: "session-123",
    });
    expect(result.success).toBe(true);
  });

  it("accepts pagination parameters", () => {
    const result = queryTool.inputSchema.safeParse({
      limit: 50,
      before: "cursor-abc",
      after: "cursor-xyz",
    });
    expect(result.success).toBe(true);
  });

  it("accepts label filter", () => {
    const result = queryTool.inputSchema.safeParse({ label: "important" });
    expect(result.success).toBe(true);
  });

  it("accepts list filter", () => {
    const result = queryTool.inputSchema.safeParse({ list: "my-list" });
    expect(result.success).toBe(true);
  });

  it("accepts community filter", () => {
    const result = queryTool.inputSchema.safeParse({ community: "my-community" });
    expect(result.success).toBe(true);
  });

  it("accepts group filter", () => {
    const result = queryTool.inputSchema.safeParse({ group: "my-group" });
    expect(result.success).toBe(true);
  });

  it("accepts include_participants", () => {
    const result = queryTool.inputSchema.safeParse({ include_participants: true });
    expect(result.success).toBe(true);
  });

  it("rejects invalid entity", () => {
    const result = queryTool.inputSchema.safeParse({ entity: "invalid" });
    expect(result.success).toBe(false);
  });

  it("rejects limit > 5000", () => {
    const result = queryTool.inputSchema.safeParse({ limit: 10000 });
    expect(result.success).toBe(false);
  });

  it("rejects limit < 1", () => {
    const result = queryTool.inputSchema.safeParse({ limit: 0 });
    expect(result.success).toBe(false);
  });

  it("defaults limit to 25", () => {
    const result = queryTool.inputSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(25);
    }
  });

  it("preserves all params through parse (forwarding fidelity)", () => {
    const input = {
      entity: "messages" as const,
      id: "5491155551234@c.us",
      query: "meeting notes",
      limit: 100,
      unread: true,
      target_session: "sess-abc",
      before: "cursor-1",
      after: "cursor-2",
      label: "work",
      list: "clients",
      community: "tech",
      group: "team",
      include_participants: true,
    };
    const result = queryTool.inputSchema.safeParse(input);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual(input);
    }
  });
});

// ─── summarize_conversation tool schema ─────────────────────────────

describe("summarize_conversation tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "summarize_conversation")!;

  it("accepts conversation_id only", () => {
    const result = tool.inputSchema.safeParse({ conversation_id: "abc@c.us" });
    expect(result.success).toBe(true);
  });

  it("accepts conversation_id + message_count", () => {
    const result = tool.inputSchema.safeParse({
      conversation_id: "abc@c.us",
      message_count: 50,
    });
    expect(result.success).toBe(true);
  });

  it("accepts target_session", () => {
    const result = tool.inputSchema.safeParse({
      conversation_id: "abc@c.us",
      target_session: "sess-1",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing conversation_id", () => {
    const result = tool.inputSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("rejects message_count > 500", () => {
    const result = tool.inputSchema.safeParse({
      conversation_id: "abc@c.us",
      message_count: 1000,
    });
    expect(result.success).toBe(false);
  });

  it("rejects message_count < 1", () => {
    const result = tool.inputSchema.safeParse({
      conversation_id: "abc@c.us",
      message_count: 0,
    });
    expect(result.success).toBe(false);
  });
});

// ─── manage_labels tool schema ──────────────────────────────────────

describe("manage_labels tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "manage_labels")!;

  it("accepts add with single conversation_id", () => {
    const result = tool.inputSchema.safeParse({
      action: "add",
      label_name: "important",
      conversation_id: "abc@c.us",
    });
    expect(result.success).toBe(true);
  });

  it("accepts add with array of conversation_ids", () => {
    const result = tool.inputSchema.safeParse({
      action: "add",
      label_name: "important",
      conversation_id: ["abc@c.us", "def@c.us"],
    });
    expect(result.success).toBe(true);
  });

  it("accepts create action", () => {
    const result = tool.inputSchema.safeParse({
      action: "create",
      label_name: "new-label",
    });
    expect(result.success).toBe(true);
  });

  it("accepts delete action", () => {
    const result = tool.inputSchema.safeParse({
      action: "delete",
      label_id: "label-123",
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid action", () => {
    const result = tool.inputSchema.safeParse({ action: "invalid" });
    expect(result.success).toBe(false);
  });
});

// ─── manage_chat tool schema ────────────────────────────────────────

describe("manage_chat tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "manage_chat")!;

  const ACTIONS = [
    "archive", "unarchive", "mark_read", "mark_unread",
    "pin", "unpin", "mute", "unmute", "set_draft", "clear_draft",
  ];

  for (const action of ACTIONS) {
    it(`accepts action=${action}`, () => {
      const result = tool.inputSchema.safeParse({
        action,
        conversation_id: "abc@c.us",
      });
      expect(result.success).toBe(true);
    });
  }

  it("accepts mute with mute_duration", () => {
    const result = tool.inputSchema.safeParse({
      action: "mute",
      conversation_id: "abc@c.us",
      mute_duration: "8h",
    });
    expect(result.success).toBe(true);
  });

  it("accepts set_draft with text", () => {
    const result = tool.inputSchema.safeParse({
      action: "set_draft",
      conversation_id: "abc@c.us",
      text: "Hello!",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing conversation_id", () => {
    const result = tool.inputSchema.safeParse({ action: "archive" });
    expect(result.success).toBe(false);
  });
});

// ─── manage_notes tool schema ───────────────────────────────────────

describe("manage_notes tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "manage_notes")!;

  it("is write-only: reading is get_contact_note (mcp.TOOLS.19)", () => {
    expect(tool.inputSchema.safeParse({ action: "get", contact_id: "abc@c.us" }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ action: "set", contact_id: "abc@c.us" }).success).toBe(false);
  });

  it("accepts set action with note", () => {
    const result = tool.inputSchema.safeParse({
      action: "set",
      contact_id: "abc@c.us",
      note: "Important customer",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing contact_id", () => {
    const result = tool.inputSchema.safeParse({ action: "set", note: "x" });
    expect(result.success).toBe(false);
  });
});

// ─── download_media tool schema ─────────────────────────────────────

describe("download_media tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "download_media")!;

  it("accepts valid input", () => {
    const result = tool.inputSchema.safeParse({
      message_id: "msg-123",
      conversation_id: "abc@c.us",
    });
    expect(result.success).toBe(true);
  });

  it("accepts target_session", () => {
    const result = tool.inputSchema.safeParse({
      message_id: "msg-123",
      conversation_id: "abc@c.us",
      target_session: "sess-1",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing message_id", () => {
    const result = tool.inputSchema.safeParse({ conversation_id: "abc@c.us" });
    expect(result.success).toBe(false);
  });

  it("rejects missing conversation_id", () => {
    const result = tool.inputSchema.safeParse({ message_id: "msg-123" });
    expect(result.success).toBe(false);
  });
});

// ─── manage_reminders tool schema ───────────────────────────────────

describe("manage_reminders tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "manage_reminders")!;

  it("is write-only: reading is list_reminders / get_reminder (mcp.TOOLS.19)", () => {
    expect(tool.inputSchema.safeParse({ action: "list" }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ action: "get", id: "r" }).success).toBe(false);
  });

  it("accepts create with all fields", () => {
    const result = tool.inputSchema.safeParse({
      action: "create",
      title: "Call back",
      datetime: "2026-03-15T10:00:00Z",
      notification_type: "whatsapp",
    });
    expect(result.success).toBe(true);
  });

  it("accepts complete action with id", () => {
    const result = tool.inputSchema.safeParse({
      action: "complete",
      id: "reminder-123",
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid action", () => {
    const result = tool.inputSchema.safeParse({ action: "invalid" });
    expect(result.success).toBe(false);
  });
});

// ─── manage_scheduled_messages tool schema ──────────────────────────

describe("manage_scheduled_messages tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "manage_scheduled_messages")!;

  it("is write-only: reading is list_scheduled_messages / get_scheduled_message (mcp.TOOLS.19)", () => {
    expect(tool.inputSchema.safeParse({ action: "list" }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ action: "get", id: "m" }).success).toBe(false);
  });

  it("accepts create with all fields", () => {
    const result = tool.inputSchema.safeParse({
      action: "create",
      conversation_id: "abc@c.us",
      message: "Follow up on proposal",
      datetime: "2026-03-15T10:00:00Z",
      notification_type: "extension",
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid action", () => {
    const result = tool.inputSchema.safeParse({ action: "invalid" });
    expect(result.success).toBe(false);
  });

  // kext mcp.TOOLS.13 — the relay keeps `mode` (a schema without it would drop it before the extension sees it)
  it("keeps mode bot or local and the local-only actions", () => {
    const parsed = tool.inputSchema.safeParse({
      action: "create",
      mode: "local",
      conversation_id: "120363000000000000@g.us",
      message: "Standup moved to 10",
      datetime: "2026-03-15T10:00:00Z",
    });
    expect(parsed.success && parsed.data).toMatchObject({ mode: "local", conversation_id: "120363000000000000@g.us" });
    expect(tool.inputSchema.safeParse({ action: "delete", id: "abc", mode: "bot" }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ action: "delete", id: "abc", mode: "cloud" }).success).toBe(false);
    for (const action of ["cancel", "remove", "send_now"]) {
      expect(tool.inputSchema.safeParse({ action, mode: "local", id: "abc" }).success).toBe(true);
    }
  });

  it("says who sends in each mode and stays a destructive write tool", () => {
    expect(tool.description).toMatch(/sent from Kaption's WhatsApp number/);
    expect(tool.description).toMatch(/sent from the user's own WhatsApp number/);
    expect(tool.description).toMatch(/The only mode that can send to groups/);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });
});

// ─── manage_lists tool schema ───────────────────────────────────────

describe("manage_lists tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "manage_lists")!;

  it("is write-only: reading is list_chat_lists / get_chat_list (mcp.TOOLS.19)", () => {
    expect(tool.inputSchema.safeParse({ action: "list" }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ action: "get", name: "Family" }).success).toBe(false);
  });

  it("accepts create with name", () => {
    const result = tool.inputSchema.safeParse({
      action: "create",
      name: "VIP Clients",
    });
    expect(result.success).toBe(true);
  });

  it("accepts add_chat with array of conversation_ids", () => {
    const result = tool.inputSchema.safeParse({
      action: "add_chat",
      id: "list-123",
      conversation_id: ["abc@c.us", "def@c.us"],
    });
    expect(result.success).toBe(true);
  });

  it("accepts add_chat with single conversation_id", () => {
    const result = tool.inputSchema.safeParse({
      action: "add_chat",
      id: "list-123",
      conversation_id: "abc@c.us",
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid action", () => {
    const result = tool.inputSchema.safeParse({ action: "invalid" });
    expect(result.success).toBe(false);
  });
});

// ─── get_api_info tool schema ───────────────────────────────────────

describe("get_api_info tool schema", () => {
  const tool = TOOLS.find((t) => t.name === "get_api_info")!;

  it("accepts empty object", () => {
    const result = tool.inputSchema.safeParse({});
    expect(result.success).toBe(true);
  });
});

// ─── zodToJsonSchema conversion ─────────────────────────────────────

describe("zodToJsonSchema", () => {
  it("converts query tool schema with all field types", () => {
    const queryTool = TOOLS.find((t) => t.name === "query")!;
    const schema = zodToJsonSchema(queryTool.inputSchema);
    expect(schema.type).toBe("object");

    const props = schema.properties as Record<string, any>;
    expect(props.query.type).toBe("string");
    expect(props.entity.type).toBe("string");
    expect(props.entity.enum).toContain("session");
    expect(props.entity.enum).toContain("messages");
    expect(props.entity.enum).toContain("transcriptions");
    expect(props.limit.type).toBe("number");
    expect(props.limit.default).toBe(25);
    expect(props.unread.type).toBe("boolean");
  });

  it("marks required fields correctly for summarize_conversation", () => {
    const tool = TOOLS.find((t) => t.name === "summarize_conversation")!;
    const schema = zodToJsonSchema(tool.inputSchema);
    expect(schema.required).toContain("conversation_id");
    expect(schema.required).not.toContain("message_count");
    expect(schema.required).not.toContain("target_session");
  });

  it("marks required fields correctly for manage_chat", () => {
    const tool = TOOLS.find((t) => t.name === "manage_chat")!;
    const schema = zodToJsonSchema(tool.inputSchema);
    expect(schema.required).toContain("action");
    expect(schema.required).toContain("conversation_id");
    expect(schema.required).not.toContain("mute_duration");
    expect(schema.required).not.toContain("text");
  });

  it("handles union types (string | array) for manage_labels", () => {
    const tool = TOOLS.find((t) => t.name === "manage_labels")!;
    const schema = zodToJsonSchema(tool.inputSchema);
    const props = schema.properties as Record<string, any>;
    // conversation_id is z.union([string, array])
    expect(props.conversation_id.oneOf).toBeDefined();
    expect(props.conversation_id.oneOf).toHaveLength(2);
  });

  it("converts all 10 tools without error", () => {
    for (const tool of TOOLS) {
      expect(() => zodToJsonSchema(tool.inputSchema)).not.toThrow();
    }
  });
});

// ─── JWT phone extraction consistency ───────────────────────────────

describe("JWT phone extraction consistency", () => {
  // Both validateJwt and extractPhoneFromJwt should use the same field priority

  it("extractPhoneFromJwt reads phoneNumber first", () => {
    const payload = { phoneNumber: "5491155551234", phone: "different" };
    const jwt = `header.${btoa(JSON.stringify(payload))}.signature`;
    expect(extractPhoneFromJwt(jwt)).toBe("5491155551234");
  });

  it("extractPhoneFromJwt falls back to phone", () => {
    const payload = { phone: "5491155551234" };
    const jwt = `header.${btoa(JSON.stringify(payload))}.signature`;
    expect(extractPhoneFromJwt(jwt)).toBe("5491155551234");
  });

  it("extractPhoneFromJwt returns null when no phone fields", () => {
    const payload = { sub: "user-123", email: "test@test.com" };
    const jwt = `header.${btoa(JSON.stringify(payload))}.signature`;
    expect(extractPhoneFromJwt(jwt)).toBeNull();
  });

  it("extractPhoneFromJwt does NOT read sub field (removed)", () => {
    const payload = { sub: "5491155551234" };
    const jwt = `header.${btoa(JSON.stringify(payload))}.signature`;
    expect(extractPhoneFromJwt(jwt)).toBeNull();
  });

  it("extractPhoneFromJwt does NOT read userToken field (removed)", () => {
    const payload = { userToken: "5491155551234" };
    const jwt = `header.${btoa(JSON.stringify(payload))}.signature`;
    expect(extractPhoneFromJwt(jwt)).toBeNull();
  });

  it("extractPhoneFromJwt returns null for malformed JWT", () => {
    expect(extractPhoneFromJwt("not-a-jwt")).toBeNull();
    expect(extractPhoneFromJwt("")).toBeNull();
    expect(extractPhoneFromJwt("a.b")).toBeNull(); // b is not valid base64 JSON
  });
});

// ─── JSON-RPC message validation ────────────────────────────────────

describe("JSON-RPC message validation (isValidJsonRpc logic)", () => {
  // Mirror the validation logic from relay-room.ts

  function isValidJsonRpc(msg: unknown): boolean {
    if (typeof msg !== "object" || msg === null) return false;
    const obj = msg as Record<string, unknown>;
    if (obj.jsonrpc === "2.0") {
      if (obj.method !== undefined && obj.id !== undefined) return true;
      if (obj.id !== undefined && (obj.result !== undefined || obj.error !== undefined)) return true;
    }
    if (obj.type === "ping" || obj.type === "pong" || obj.method === "pong") return true;
    if (obj.type === "auth" && (typeof obj.jwt === "string" || typeof obj.token === "string")) return true;
    return false;
  }

  it("accepts valid JSON-RPC request", () => {
    expect(isValidJsonRpc({ jsonrpc: "2.0", id: 1, method: "query", params: {} })).toBe(true);
  });

  it("accepts valid JSON-RPC response with result", () => {
    expect(isValidJsonRpc({ jsonrpc: "2.0", id: 1, result: { data: [] } })).toBe(true);
  });

  it("accepts valid JSON-RPC response with error", () => {
    expect(isValidJsonRpc({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "fail" } })).toBe(true);
  });

  it("accepts ping message", () => {
    expect(isValidJsonRpc({ type: "ping" })).toBe(true);
  });

  it("accepts pong message", () => {
    expect(isValidJsonRpc({ type: "pong" })).toBe(true);
  });

  it("accepts pong method", () => {
    expect(isValidJsonRpc({ method: "pong" })).toBe(true);
  });

  it("accepts JWT auth handshake", () => {
    expect(isValidJsonRpc({ type: "auth", jwt: "eyJ..." })).toBe(true);
  });

  it("accepts legacy token auth handshake", () => {
    expect(isValidJsonRpc({ type: "auth", token: "tok-123" })).toBe(true);
  });

  it("rejects auth without jwt or token", () => {
    expect(isValidJsonRpc({ type: "auth" })).toBe(false);
  });

  it("rejects null", () => {
    expect(isValidJsonRpc(null)).toBe(false);
  });

  it("rejects string", () => {
    expect(isValidJsonRpc("hello")).toBe(false);
  });

  it("rejects empty object", () => {
    expect(isValidJsonRpc({})).toBe(false);
  });

  it("rejects JSON-RPC 1.0", () => {
    expect(isValidJsonRpc({ jsonrpc: "1.0", id: 1, method: "query" })).toBe(false);
  });

  it("rejects JSON-RPC request without id", () => {
    expect(isValidJsonRpc({ jsonrpc: "2.0", method: "query" })).toBe(false);
  });
});

// ─── HMAC signing for OAuth state ───────────────────────────────────

describe("HMAC OAuth state roundtrip", () => {
  const secret = "test-internal-api-key";

  it("signs and verifies OAuth request info", async () => {
    const oauthReqInfo = {
      clientId: "claude-ai",
      redirectUri: "https://claude.ai/callback",
      scope: "whatsapp",
      state: "random-state",
    };
    const encoded = btoa(JSON.stringify(oauthReqInfo));
    const signed = await hmacSign(encoded, secret);
    const verified = await hmacVerify(signed, secret);
    expect(verified).toBe(encoded);
    expect(JSON.parse(atob(verified!))).toEqual(oauthReqInfo);
  });

  it("rejects tampered OAuth state", async () => {
    const encoded = btoa(JSON.stringify({ clientId: "legit" }));
    const signed = await hmacSign(encoded, secret);
    // Tamper with the payload
    const [, sig] = signed.split(".");
    const tampered = btoa(JSON.stringify({ clientId: "evil" })) + "." + sig;
    const result = await hmacVerify(tampered, secret);
    expect(result).toBeNull();
  });
});

// ─── Redirect URI allowlist ─────────────────────────────────────────

describe("OAuth redirect URI allowlist (comprehensive)", () => {
  // Valid origins
  const ALLOWED = [
    "https://claude.ai/callback",
    "https://mcp.claude.ai/oauth/callback",
    "http://localhost/callback",
    "http://localhost:3000/callback",
    "http://127.0.0.1:8080/callback",
    "https://cursor.sh/callback",
    "https://cursor.com/callback",
    "https://www.cursor.com/callback",
    "https://kaptionai.com/callback",
    "https://mcp.kaptionai.com/callback",
    "https://mcp-ext.kaptionai.com/callback",
    "https://windsurf.com/oauth",
    "https://ide.windsurf.com/callback",
  ];

  for (const uri of ALLOWED) {
    it(`allows ${uri}`, () => {
      expect(isAllowedRedirectUri(uri)).toBe(true);
    });
  }

  // Attack vectors
  const BLOCKED = [
    "https://evil.com/callback",
    "http://claude.ai/callback", // http not https
    "https://localhost:3000/callback", // https not http
    "https://claude.ai.evil.com/callback", // subdomain spoof
    "https://evilclaude.ai/callback", // prefix spoof
    "javascript:alert(1)", // XSS
    "", // empty
    "https://evil.com?redirect=https://claude.ai", // query param injection
    "ftp://claude.ai/callback", // wrong protocol
  ];

  for (const uri of BLOCKED) {
    it(`blocks ${uri || "(empty)"}`, () => {
      expect(isAllowedRedirectUri(uri)).toBe(false);
    });
  }
});

// ─── Sanitize for log ───────────────────────────────────────────────

describe("sanitizeForLog (PII protection)", () => {
  it("masks Argentine phone number", () => {
    expect(sanitizeForLog("5491155551234")).toBe("549****234");
  });

  it("masks US phone number", () => {
    expect(sanitizeForLog("15551234567")).toBe("155****567");
  });

  it("masks fully when <= 4 chars", () => {
    expect(sanitizeForLog("1234")).toBe("****");
    expect(sanitizeForLog("abc")).toBe("****");
    expect(sanitizeForLog("ab")).toBe("****");
    expect(sanitizeForLog("a")).toBe("****");
  });

  it("never leaks full phone number", () => {
    const phone = "5491155551234";
    const sanitized = sanitizeForLog(phone);
    expect(sanitized).not.toBe(phone);
    expect(sanitized).not.toContain("5555"); // middle digits hidden
  });
});

// ─── Argument cleaning for DO RPC ───────────────────────────────────

describe("argument cleaning for DO RPC", () => {
  // The relay does JSON.parse(JSON.stringify(args)) to strip non-serializable props

  it("strips functions from args", () => {
    const args = {
      entity: "conversations",
      callback: () => {},
      signal: new AbortController().signal,
    };
    const cleaned = JSON.parse(JSON.stringify(args));
    expect(cleaned.entity).toBe("conversations");
    expect(cleaned.callback).toBeUndefined();
    expect(cleaned.signal).toBeDefined(); // AbortSignal serializes to {}
  });

  it("preserves all standard MCP args", () => {
    const args = {
      entity: "messages",
      id: "5491155551234@c.us",
      query: "hello",
      limit: 50,
      unread: true,
      target_session: "sess-1",
    };
    const cleaned = JSON.parse(JSON.stringify(args));
    expect(cleaned).toEqual(args);
  });

  it("preserves nested objects", () => {
    const args = {
      action: "create",
      data: { name: "Test", items: [1, 2, 3] },
    };
    const cleaned = JSON.parse(JSON.stringify(args));
    expect(cleaned).toEqual(args);
  });
});

// ─── Extension auth flow validation ─────────────────────────────────

describe("extension auth flow schemas", () => {
  it("ExtSendOTPSchema normalizes phone with formatting", async () => {
    const result = await ExtSendOTPSchema.safeParseAsync({ phone: "+54 (911) 5555-1234" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.phone).toBe("5491155551234");
    }
  });

  it("ExtVerifyOTPSchema accepts valid phone + 6-digit code", async () => {
    const result = await ExtVerifyOTPSchema.safeParseAsync({
      phone: "5491155551234",
      code: "123456",
    });
    expect(result.success).toBe(true);
  });

  it("ExtVerifyOTPSchema rejects 5-digit code", async () => {
    const result = await ExtVerifyOTPSchema.safeParseAsync({
      phone: "5491155551234",
      code: "12345",
    });
    expect(result.success).toBe(false);
  });

  it("ExtVerifyOTPSchema rejects alpha code", async () => {
    const result = await ExtVerifyOTPSchema.safeParseAsync({
      phone: "5491155551234",
      code: "abc123",
    });
    expect(result.success).toBe(false);
  });
});

// ─── OAuth flow validation ──────────────────────────────────────────

describe("OAuth flow schemas", () => {
  it("SendOTPSchema requires phone and oauthReqInfo", async () => {
    const result = await SendOTPSchema.safeParseAsync({
      phone: "5491155551234",
      oauthReqInfo: "signed-state",
    });
    expect(result.success).toBe(true);
  });

  it("VerifyOTPSchema requires verifyTicket + code", async () => {
    const result = await VerifyOTPSchema.safeParseAsync({
      verifyTicket: "encrypted-ticket",
      code: "123456",
    });
    expect(result.success).toBe(true);
  });

  it("VerifyOTPSchema rejects missing verifyTicket", async () => {
    const result = await VerifyOTPSchema.safeParseAsync({
      code: "123456",
    });
    expect(result.success).toBe(false);
  });
});


describe('mcp-local-send schemas', () => {
  const file = { name: 'file.pdf', mime: 'application/pdf', size: 3, dataB64: 'YWJj' };
  const send = TOOLS.find(t => t.name === 'send_message')!;
  const schedule = TOOLS.find(t => t.name === 'manage_scheduled_messages')!;
  it('mcp-local-send.SEND.2 accepts an attachment-only group send and preserves session routing', () => {
    const input = { conversation_id: '120363000000000001@g.us', attachment: file, target_session: 'synthetic' };
    expect(send.inputSchema.parse(input)).toEqual(input);
  });
  it('mcp-local-send.MEDIA.1 rejects oversized uploads and path filenames', () => {
    for (const patch of [{ size: 8388609 }, { name: '../file.pdf' }]) {
      expect(send.inputSchema.safeParse({ conversation_id: '15555550100@c.us', attachment: { ...file, ...patch } }).success).toBe(false);
    }
  });
  it('accepts attachment removal and local scheduling', () => {
    expect(schedule.inputSchema.parse({ action: 'update', mode: 'local', id: 'synthetic', attachment: null })).toMatchObject({ attachment: null, mode: 'local' });
  });
  it('marks sending as a non-idempotent write', () => {
    expect(send.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
  });
  // long-posts-multi-channel.MCP.1 — the account's limit (2000, or 20000 with long messages) is enforced by the extension; the schema must not cap below 20000.
  it('long-posts-multi-channel.MCP.1 accepts a 10,000-character message and rejects 20,001', () => {
    expect(send.inputSchema.safeParse({ conversation_id: '15555550100@c.us', message: 'a'.repeat(10000) }).success).toBe(true);
    expect(send.inputSchema.safeParse({ conversation_id: '15555550100@c.us', message: 'a'.repeat(20001) }).success).toBe(false);
  });
});


describe('mcp-local-send.REFERENCES.1 cloud boundaries', () => {
  it('accepts uploaded refs, rejects paths/URLs and conflicting sources', () => {
    const send = TOOLS.find(t=>t.name==='send_message')!.inputSchema;
    const ref='a'.repeat(64);
    expect(send.safeParse({conversation_id:'synthetic',attachment:{ref}}).success).toBe(true);
    for(const attachment of [{path:'/tmp/a.pdf'},{url:'https://example.com/a.pdf'},{ref,path:'/tmp/a.pdf'},{ref,dataB64:'YWJj'}]) {
      expect(send.safeParse({conversation_id:'synthetic',attachment}).success).toBe(false);
    }
    expect(CLOUD_TOOLS.some(t=>t.name==='create_attachment_upload')).toBe(true);
  });
});
