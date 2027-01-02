/**
 * POST /connect/remember — mcp.CONNECT_CODE.4: the /connect page hands over the code from its URL fragment (never
 * sent to a server by the browser on its own), and this browser remembers it for Kaption's sign-in page: an HttpOnly
 * cookie for this site only, as long as the code lasts. Answers the masked phone.
 */
import { cookies } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
  CONNECT_CODE_TTL_SECONDS,
  CONNECT_COOKIE,
  connectDeps,
  countFailedRedeem,
  maskPhone,
  normalizeConnectCode,
  peekConnectCode,
  redeemLimit,
} from "@/src/connect-code";
import type { Env } from "@/src/types";
import { errorBody, jsonError } from "@/app/i18n";
import { withHeaders } from "@/src/problem";
import { rateLimitHeaders, tooManyRequests } from "@/src/rate-limit";
import { pluginAllowed } from "@/src/chatgpt-plugin";
import { CONNECT_V2_COOKIE, CONNECT_V2_COOKIE_MAX_AGE, rememberLogLine } from "@/src/connect-flow-v2";

export async function POST(request: Request): Promise<Response> {
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return jsonError("Invalid content type", { status: 400, code: "invalid_content_type" });
  }
  const { env } = getCloudflareContext() as unknown as { env: Env };
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  // Only wrong codes count against this limit.
  const limit = await redeemLimit(env.OAUTH_KV, ip);
  if (limit.remaining <= 0) {
    const message = "Too many tries. Wait a few minutes and try again.";
    return tooManyRequests(limit, message, { extra: errorBody(message) });
  }
  let body: { code?: unknown; v2?: unknown; app?: unknown; plugin?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const code = normalizeConnectCode(body.code);
  const phone = code ? await peekConnectCode(connectDeps(env), code) : null;
  if (!code || !phone) {
    const after = await countFailedRedeem(env.OAUTH_KV, ip);
    return jsonError("This code doesn't work any more. Get a new one in Kaption.", {
      status: 400,
      code: "connect_code_expired",
      headers: rateLimitHeaders(after),
    });
  }
  const jar = await cookies();
  jar.set(CONNECT_COOKIE, code, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/authorize",
    maxAge: CONNECT_CODE_TTL_SECONDS,
  });
  // mcp-connect-flow.FLAG.3, KPI.4 — a go=1 page (Kaption's MCP_CONNECT_FLOW_V2): this browser gets the v2 sign-in.
  if (body.v2 === true) {
    jar.set(CONNECT_V2_COOKIE, "1", { httpOnly: true, secure: true, sameSite: "lax", path: "/authorize", maxAge: CONNECT_V2_COOKIE_MAX_AGE });
    console.log(rememberLogLine(body.app));
  }
  // mcp-chatgpt-plugin.RELAY.1, 4 — the page asked for the plugin and the relay's switches allow it.
  const plugin = body.app === "chatgpt" && pluginAllowed(body.plugin, env.MCP_CHATGPT_PLUGIN, env.MCP_CHATGPT_PLUGIN_DEFAULT);
  if (plugin) console.log(`[connect_v2] plugin redirect${body.plugin === "default" ? " default" : ""}`);
  return withHeaders(Response.json({ masked: maskPhone(phone), ...(plugin ? { plugin: true } : {}) }), rateLimitHeaders(limit));
}
