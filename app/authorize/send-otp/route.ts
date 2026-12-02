/**
 * POST /authorize/send-otp — Send OTP for OAuth authorization flow.
 *
 * Security: [M7] CSRF via Content-Type + Origin validation, [M1] IP rate limiting, [H1] no key leaks.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { SendOTPSchema } from "@/src/schemas";
import { createVerifyTicket, deriveAccountRef, generateOTP, sanitizeForLog } from "@/src/otp";
import { beginSend, clientIp } from "@/src/otp-routes";
import type { Env } from "@/src/types";
import { jsonError } from "@/app/i18n";
import { withHeaders } from "@/src/problem";
import { audit, gateSignIn } from "@/src/another-app";

export async function POST(request: Request): Promise<Response> {
  // [M7] Validate Content-Type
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

  const parsed = await SendOTPSchema.safeParseAsync(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message || "Invalid input";
    return jsonError(msg, { status: 400, code: "invalid_input" });
  }

  const { phone, oauthReqInfo } = parsed.data;
  const accountRef = await deriveAccountRef(phone, env.PHONE_REF_SECRET);
  if (!accountRef) {
    return jsonError("Invalid phone number format", { status: 400, code: "invalid_phone" });
  }

  // mcp.ANOTHER_APP.6-7 — an unknown website: the tick, the switch and the phone before any code is sent. A known
  // app's request passes straight through.
  const gate = await gateSignIn(env, oauthReqInfo, {
    trusted: (raw as { trustedSite?: unknown } | null)?.trustedSite,
    phone,
  });
  if (gate?.kind === "refused") {
    if (gate.code !== "trust_required") {
      await audit(env.OAUTH_KV, { event: "refused", accountRef, reason: gate.code });
    }
    return jsonError(gate.message, { status: gate.status, code: gate.code });
  }

  // The dedicated synthetic review account uses a static password because
  // OpenAI's reviewers cannot be required to complete SMS or OTP challenges.
  // Ordinary users never see a reviewer-specific control: only the exact
  // configured phone switches the existing form into password mode.
  const reviewPhone = env.OPENAI_REVIEW_PHONE?.replace(/\D/g, "");
  const reviewPasswordHash = env.OPENAI_REVIEW_PASSWORD_SHA256?.trim();
  if (
    reviewPhone &&
    /^[a-fA-F0-9]{64}$/.test(reviewPasswordHash || "") &&
    phone === reviewPhone
  ) {
    return Response.json({ ok: true, reviewPasswordRequired: true });
  }

  // otp-guard.SENDS.1, otp-guard.SENDS.3, otp-guard.ACCOUNT.5 — [M1] counted (and refused) in the OtpGuard objects.
  const code = generateOTP();
  const sendGate = await beginSend(env, { accountRef, ip: clientIp(request), kind: "send", code });
  if (!sendGate.ok) return sendGate.response;
  const headers = sendGate.headers;

  // Send OTP via rest-api → WhatsApp Cloud API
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
      // [H1] Never leak internal details
      console.error(`[otp] Send failed for ${sanitizeForLog(phone)}: ${res.status}`);
      return jsonError("Failed to send verification code. Try again.",
        { status: 500, code: "otp_send_failed", headers },
      );
    }

    const verifyTicket = await createVerifyTicket(
      phone,
      oauthReqInfo,
      env.EPHEMERAL_STATE_SECRET,
    );
    if (!verifyTicket) {
      return jsonError("Failed to prepare verification flow.", { status: 500, code: "internal_error", headers });
    }

    return withHeaders(Response.json({ ok: true, verifyTicket }), headers);
  } catch (err) {
    // [H1] + [L2] Sanitize error logging
    console.error(`[otp] Send error for ${sanitizeForLog(phone)}`);
    return jsonError("Failed to send verification code. Try again.",
      { status: 500, code: "otp_send_failed", headers },
    );
  }
}
