/**
 * POST /ext-auth/verify-otp — Verify OTP and return cloud_token for extension.
 *
 * Security: [M7] CSRF, [H1] no key leaks, [L2] sanitized logging.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ExtVerifyOTPSchema } from "@/src/schemas";
import {
  deriveAccountRef,
  generateCloudToken,
  storeExtensionSession,
  sanitizeForLog,
} from "@/src/otp";
import { checkCode, clientIp } from "@/src/otp-routes";
import type { Env } from "@/src/types";
import { corsOptions, withCors } from "../cors";
import { jsonError } from "@/app/i18n";

export async function OPTIONS(request: Request): Promise<Response> {
  return corsOptions(request);
}

export async function POST(request: Request): Promise<Response> {
  const contentType = request.headers.get("content-type");
  if (!contentType?.includes("application/json")) {
    return withCors(jsonError("Invalid content type", { status: 400, code: "invalid_content_type" }), request);
  }

  const { env } = getCloudflareContext() as unknown as { env: Env };

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return withCors(jsonError("Invalid JSON body", { status: 400, code: "invalid_json" }), request);
  }

  const parsed = await ExtVerifyOTPSchema.safeParseAsync(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message || "Invalid input";
    return withCors(jsonError(msg, { status: 400, code: "invalid_input" }), request);
  }

  const { phone, code } = parsed.data;
  const accountRef = await deriveAccountRef(phone, env.PHONE_REF_SECRET);
  if (!accountRef) {
    return withCors(jsonError("Invalid phone number format", { status: 400, code: "invalid_phone" }), request);
  }

  // otp-guard.ACCOUNT.1-4, otp-guard.VERIFY_IP.1 — address limit, account lock, per-code attempts.
  const check = await checkCode(env, { accountRef, ip: clientIp(request), code });
  if (!check.ok) return withCors(check.response, request);

  // Generate and store a cloud token for the extension
  const cloudToken = generateCloudToken();
  await storeExtensionSession(
    env.OAUTH_KV,
    cloudToken,
    accountRef,
    phone,
    env.EPHEMERAL_STATE_SECRET,
  );

  console.log(`[ext-auth] Session created for ${sanitizeForLog(phone)}`);
  return withCors(Response.json({ ok: true, cloud_token: cloudToken }), request);
}
