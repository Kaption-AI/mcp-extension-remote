/**
 * POST /ext-auth/send-otp — Send OTP for extension authentication.
 *
 * Security: [M7] CSRF, [M1] IP rate limiting, [H1] no key leaks, [L2] sanitized logging.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ExtSendOTPSchema } from "@/src/schemas";
import { deriveAccountRef, generateOTP, sanitizeForLog } from "@/src/otp";
import { beginSend, clientIp } from "@/src/otp-routes";
import type { Env } from "@/src/types";
import { corsOptions, withCors } from "../cors";
import { jsonError } from "@/app/i18n";
import { withHeaders } from "@/src/problem";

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

  const parsed = await ExtSendOTPSchema.safeParseAsync(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message || "Invalid input";
    return withCors(jsonError(msg, { status: 400, code: "invalid_input" }), request);
  }

  const { phone } = parsed.data;
  const accountRef = await deriveAccountRef(phone, env.PHONE_REF_SECRET);
  if (!accountRef) {
    return withCors(jsonError("Invalid phone number format", { status: 400, code: "invalid_phone" }), request);
  }

  // otp-guard.SENDS.1, otp-guard.SENDS.3, otp-guard.ACCOUNT.5 — counted (and refused) in the OtpGuard objects.
  const code = generateOTP();
  const gate = await beginSend(env, { accountRef, ip: clientIp(request), kind: "send", code });
  if (!gate.ok) return withCors(gate.response, request);
  const limitHeaders = gate.headers;

  try {
    const apiBase = env.INTERNAL_API_BASE_URL.replace(/\/$/, "");
    const res = await fetch(`${apiBase}/__internal/otp/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": env.INTERNAL_API_KEY,
      },
      body: JSON.stringify({ phone, code }),
    });

    if (!res.ok) {
      console.error(`[otp] Send failed for ${sanitizeForLog(phone)}: ${res.status}`);
      return withCors(
        jsonError("Failed to send verification code. Try again.", { status: 500, code: "otp_send_failed", headers: limitHeaders }),
        request,
      );
    }

    return withCors(withHeaders(Response.json({ ok: true }), limitHeaders), request);
  } catch {
    console.error(`[otp] Send error for ${sanitizeForLog(phone)}`);
    return withCors(
      jsonError("Failed to send verification code. Try again.", { status: 500, code: "otp_send_failed", headers: limitHeaders }),
      request,
    );
  }
}
