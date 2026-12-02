/**
 * POST /authorize/resend-otp — Resend OTP for OAuth authorization flow.
 *
 * Accepts the existing verifyTicket (which contains encrypted phone + oauthReqInfo),
 * generates a NEW OTP (replacing the old one), sends it via WhatsApp, and returns
 * a fresh verifyTicket.
 *
 * Rate limited: otp-guard.SENDS.1-2 — counts toward the account's hourly codes (shared with send-otp on both flows)
 * and its own 3 per 10 minutes; otp-guard.ACCOUNT.5 — nothing is sent while the account is locked.
 *
 * Security: [M7] CSRF, [M1] rate limiting, [H1] no key leaks, [L2] sanitized logging.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { ResendOTPSchema } from "@/src/schemas";
import { createVerifyTicket, deriveAccountRef, generateOTP, readVerifyTicket, sanitizeForLog } from "@/src/otp";
import { beginSend, clientIp } from "@/src/otp-routes";
import type { Env } from "@/src/types";
import { jsonError } from "@/app/i18n";
import { withHeaders } from "@/src/problem";

export async function POST(request: Request): Promise<Response> {
  const contentType = request.headers.get("content-type");
  if (!contentType?.includes("application/json")) {
    return jsonError("Invalid content type", { status: 400, code: "invalid_content_type" });
  }

  const { env } = getCloudflareContext() as unknown as { env: Env };

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonError("Invalid JSON body", { status: 400, code: "invalid_json" });
  }

  const parsed = await ResendOTPSchema.safeParseAsync(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message || "Invalid input";
    return jsonError(msg, { status: 400, code: "invalid_input" });
  }

  const { verifyTicket } = parsed.data;

  // Decrypt the verify ticket to get phone + oauthReqInfo
  const ticket = await readVerifyTicket(verifyTicket, env.EPHEMERAL_STATE_SECRET);
  if (!ticket) {
    return jsonError("Verification session expired. Please start over.",
      { status: 400, code: "verification_expired" },
    );
  }

  const { phone, oauthReqInfo } = ticket;
  const accountRef = await deriveAccountRef(phone, env.PHONE_REF_SECRET);
  if (!accountRef) {
    return jsonError("Invalid session", { status: 400, code: "invalid_session" });
  }

  // otp-guard.SENDS.1-3 — the new code replaces the old one; counted against the account's hourly codes too.
  const code = generateOTP();
  const gate = await beginSend(env, { accountRef, ip: clientIp(request), kind: "resend", code });
  if (!gate.ok) return gate.response;
  const headers = gate.headers;

  // Send via WhatsApp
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
      console.error(`[otp-resend] Send failed for ${sanitizeForLog(phone)}: ${res.status}`);
      return jsonError("Failed to resend code. Try again.",
        { status: 500, code: "otp_send_failed", headers },
      );
    }

    // Create fresh verify ticket (resets the 5-min TTL)
    const newTicket = await createVerifyTicket(
      phone,
      oauthReqInfo,
      env.EPHEMERAL_STATE_SECRET,
    );
    if (!newTicket) {
      return jsonError("Failed to prepare verification flow.", { status: 500, code: "internal_error", headers });
    }

    return withHeaders(Response.json({ ok: true, verifyTicket: newTicket }), headers);
  } catch {
    console.error(`[otp-resend] Send error for ${sanitizeForLog(phone)}`);
    return jsonError("Failed to resend code. Try again.",
      { status: 500, code: "otp_send_failed", headers },
    );
  }
}
