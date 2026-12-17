/**
 * POST /authorize/setup/poll — mcp-connect-flow.SETUP_SIGNIN.6, SETUP_CLAIM.6: waiting, or the finished sign-in's
 * redirect once Kaption approved (src/setup-signin.ts).
 */
import { cookies } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "@/src/types";
import { jsonError } from "@/app/i18n";
import { setupDeps } from "@/src/setup-routes";
import { SETUP_COOKIE, pollSetupSignIn } from "@/src/setup-signin";

export async function POST(request: Request): Promise<Response> {
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return jsonError("Invalid content type", { status: 400, code: "invalid_content_type" });
  }
  const { env, ctx } = getCloudflareContext() as unknown as { env: Env; ctx?: ExecutionContext };
  let body: { attempt?: unknown; oauthReqInfo?: unknown } = {};
  try { body = await request.json(); } catch { body = {}; }
  const jar = await cookies();
  // mcp-connect-flow.SETUP_KPI.4 — the GA4 event rides on waitUntil.
  const answer = await pollSetupSignIn(env, setupDeps(env), body, jar.get(SETUP_COOKIE)?.value, ctx ? (p) => ctx.waitUntil(p) : null);
  if (!answer.ok) return jsonError(answer.error, { status: answer.status, code: answer.error });
  if (answer.status === "done") jar.delete(SETUP_COOKIE);
  return Response.json(answer, { headers: { "Cache-Control": "no-store" } });
}
