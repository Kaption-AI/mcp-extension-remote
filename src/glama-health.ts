/**
 * Glama health checks without a WhatsApp sign-in.
 *
 * Glama marks a connector Unhealthy when it can't connect, and every /mcp request here needs an OAuth sign-in tied to
 * a live WhatsApp account. Instead of keeping a test account signed in for Glama, its test profile sends one fixed
 * token (Authorization: Bearer <token>). With that token /mcp answers a discovery-only session: initialize, ping and
 * the lists (tools come from the same TOOLS table every client gets). Any tool call is refused, so the token reads
 * nothing from WhatsApp and can't act on any account. Only the token's SHA-256 is in the code; the token lives in
 * Glama's test profile.
 */
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { constantTimeEqual, sha256Hex } from "./api-crypto";
import { getToolsForMCP } from "./tools";

const GLAMA_HEALTH_TOKEN_SHA256 = "52ca9651dacc5a25275282a77bb55cd4727f1140ce724569374ff224f4c1b468";

export const SERVER_INFO = { name: "Kaption WhatsApp MCP (Cloud)", version: "1.0.0" };

/** True when the request carries Glama's health-check token. */
export async function isGlamaHealthRequest(request: Request): Promise<boolean> {
  const auth = request.headers.get("Authorization") ?? "";
  const m = /^Bearer\s+(glama_health_[A-Za-z0-9]+)$/.exec(auth.trim());
  if (!m) return false;
  return constantTimeEqual(await sha256Hex(m[1]), GLAMA_HEALTH_TOKEN_SHA256);
}

type RpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function answer(msg: RpcMessage): Record<string, unknown> | null {
  if (msg.id === undefined || msg.id === null) return null; // notification: nothing to say
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      const asked = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      return ok({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: "Health-check session: tools can be listed but not called. Sign in at https://kaptionai.com/mcp/ to use them.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: getToolsForMCP() });
    case "resources/list":
      return ok({ resources: [] });
    case "resources/templates/list":
      return ok({ resourceTemplates: [] });
    case "prompts/list":
      return ok({ prompts: [] });
    case "tools/call":
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Health-check session: tools can't be called. Sign in at https://kaptionai.com/mcp/ to use them." } };
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

/** Streamable HTTP, answered as plain JSON (no session, no SSE stream). */
export async function glamaHealthResponse(request: Request): Promise<Response> {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method === "GET") {
    return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }), { status: 400, headers });
  }
  const batch = Array.isArray(body);
  const replies = (batch ? (body as RpcMessage[]) : [body as RpcMessage]).map(answer).filter((r) => r !== null);
  if (replies.length === 0) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(batch ? replies : replies[0]), { status: 200, headers });
}
