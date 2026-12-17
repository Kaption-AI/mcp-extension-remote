/**
 * POST /authorize/setup/start — mcp-connect-flow.SETUP_SIGNIN.7: the setup sign-in page's attempt (src/setup-signin.ts).
 */
import { cookies } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "@/src/types";
import { jsonError } from "@/app/i18n";
import { ATTEMPT_TTL_SECONDS } from "@/src/setup-id";
import { setupDeps } from "@/src/setup-routes";
import { SETUP_COOKIE, startSetupSignIn } from "@/src/setup-signin";

export async function POST(request: Request): Promise<Response> {
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return jsonError("Invalid content type", { status: 400, code: "invalid_content_type" });
  }
  const { env, ctx } = getCloudflareContext() as unknown as { env: Env; ctx?: ExecutionContext };
  let body: { setup?: unknown; oauthReqInfo?: unknown; ref?: unknown; lang?: unknown } = {};
  try { body = await request.json(); } catch { body = {}; }
  // mcp-connect-flow.SETUP_KPI.4 — the GA4 event rides on waitUntil.
  const answer = await startSetupSignIn(env, setupDeps(env), body, ctx ? (p) => ctx.waitUntil(p) : null);
  if (!answer.ok) return jsonError(answer.error, { status: answer.status, code: answer.error });
  const jar = await cookies();
  jar.set(SETUP_COOKIE, answer.cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/authorize", maxAge: ATTEMPT_TTL_SECONDS });
  const { cookie: _cookie, ok: _ok, ...shown } = answer;
  return Response.json(shown, { headers: { "Cache-Control": "no-store" } });
}
