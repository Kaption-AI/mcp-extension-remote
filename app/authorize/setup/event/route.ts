/**
 * POST /authorize/setup/event — mcp-connect-flow.SETUP_KPI.6: the setup sign-in page's click beacons
 * (navigator.sendBeacon), forwarded to GA4 when GA4_MP_API_SECRET is set (src/setup-signin.ts). Under /authorize so the
 * page's HttpOnly attempt cookie comes along. The page never waits for this answer.
 */
import { cookies } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "@/src/types";
import { jsonError } from "@/app/i18n";
import { setupDeps } from "@/src/setup-routes";
import { SETUP_COOKIE, recordSetupClick } from "@/src/setup-signin";

export async function POST(request: Request): Promise<Response> {
  const { env, ctx } = getCloudflareContext() as unknown as { env: Env; ctx?: ExecutionContext };
  // sendBeacon sends a Blob or text: read the body as text whatever its content type, and keep it small.
  let body: { name?: unknown; store?: unknown; attempt?: unknown } = {};
  try {
    const text = await request.text();
    const parsed = text.length <= 1024 ? JSON.parse(text) : null;
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    body = {};
  }
  const jar = await cookies();
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const answer = await recordSetupClick(env, setupDeps(env), body, jar.get(SETUP_COOKIE)?.value, ip, ctx ? (p) => ctx.waitUntil(p) : null);
  if (!answer.ok) return jsonError(answer.error, { status: answer.status, code: answer.error });
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
