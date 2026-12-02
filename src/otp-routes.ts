/**
 * otp-guard — what the four sign-in code routes share: counting a send (send-otp on both flows, resend-otp) and
 * checking a guess (verify-otp on both flows), with the answers the pages show.
 */
import { errorBody, jsonError } from "../app/i18n";
import { rateLimitHeaders, tooManyRequests } from "./rate-limit";
import { OTP_LIMITS, accountGuard, ipGuard, type GuardNamespace } from "./otp-guard";

type GuardEnv = { OTP_GUARD?: GuardNamespace };

export const OTP_LOCKED_MESSAGE = (minutes: number) =>
  `Too many wrong codes. For your security, sign-in is paused. Try again in ${minutes} minutes.`;

/** otp-guard.ACCOUNT.4-5 — 429 otp_locked with Retry-After and a readable message. */
function lockedResponse(retryAfter: number): Response {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  return jsonError(OTP_LOCKED_MESSAGE(minutes), {
    status: 429,
    code: "otp_locked",
    headers: { "Retry-After": String(retryAfter) },
    extra: { retry_after: retryAfter },
  });
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

/**
 * Count one code being sent to an account from an address, and keep `code` as its pending code.
 * otp-guard.SENDS.1-4, otp-guard.ACCOUNT.5. On success, the RateLimit headers to send along.
 */
export async function beginSend(
  env: GuardEnv,
  input: { accountRef: string; ip: string; kind: "send" | "resend"; code: string },
): Promise<{ ok: true; headers: Record<string, string> } | { ok: false; response: Response }> {
  const sendFailed = input.kind === "resend" ? "Failed to resend code. Try again." : "Failed to send verification code. Try again.";
  try {
    const ip = ipGuard(env, input.ip);
    const ipTake = await ip.take(OTP_LIMITS.ipSends);
    if (!ipTake.ok) {
      const message = "Too many requests. Try again later.";
      return { ok: false, response: tooManyRequests(ipTake.limit, message, { extra: errorBody(message) }) };
    }
    const answer = await accountGuard(env, input.accountRef).send(input.kind, input.code);
    if (answer.ok) {
      return { ok: true, headers: rateLimitHeaders(...answer.limits, ipTake.limit) };
    }
    // Not sent: the address keeps its unit.
    await ip.refund(OTP_LIMITS.ipSends);
    if (answer.code === "otp_locked") return { ok: false, response: lockedResponse(answer.retryAfter) };
    const message =
      answer.limit.policy === OTP_LIMITS.accountResends.name
        ? "Too many resend attempts. Please wait a few minutes."
        : "Too many OTP requests. Try again in an hour.";
    return { ok: false, response: tooManyRequests(answer.limit, message, { extra: errorBody(message) }) };
  } catch (err) {
    // otp-guard.STORE.4 — fail closed.
    console.error(`[otp] guard unavailable on send: ${(err as Error)?.message ?? err}`);
    return { ok: false, response: jsonError(sendFailed, { status: 500, code: "otp_send_failed" }) };
  }
}

/**
 * Check a guess for an account from an address. otp-guard.CODE.2-4, otp-guard.ACCOUNT.1-7, otp-guard.VERIFY_IP.1-2
 */
export async function checkCode(
  env: GuardEnv,
  input: { accountRef: string; ip: string; code: string },
): Promise<{ ok: true } | { ok: false; response: Response }> {
  try {
    const ip = ipGuard(env, input.ip);
    // otp-guard.VERIFY_IP.1 — the address is checked before the code is looked at.
    const ipTake = await ip.take(OTP_LIMITS.ipVerifies);
    if (!ipTake.ok) {
      const message = "Too many attempts. Try again later.";
      return { ok: false, response: tooManyRequests(ipTake.limit, message, { extra: errorBody(message) }) };
    }
    const answer = await accountGuard(env, input.accountRef).verify(input.code);
    if (answer.ok) {
      // otp-guard.VERIFY_IP.2
      await ip.refund(OTP_LIMITS.ipVerifies);
      return { ok: true };
    }
    const headers = rateLimitHeaders(ipTake.limit);
    switch (answer.code) {
      case "otp_locked":
        return { ok: false, response: lockedResponse(answer.retryAfter) };
      case "otp_expired":
        // otp-guard.ACCOUNT.7 — nothing was guessed.
        await ip.refund(OTP_LIMITS.ipVerifies);
        return { ok: false, response: jsonError("OTP expired or not found. Request a new code.", { status: 400, code: "otp_expired" }) };
      case "otp_attempts_exceeded":
        return { ok: false, response: jsonError("Too many attempts. Request a new code.", { status: 400, code: "otp_attempts_exceeded", headers }) };
      case "otp_invalid":
        return {
          ok: false,
          response: jsonError(`Invalid code. ${answer.remaining} attempts remaining.`, { status: 400, code: "otp_invalid", headers }),
        };
    }
  } catch (err) {
    console.error(`[otp] guard unavailable on verify: ${(err as Error)?.message ?? err}`);
    return { ok: false, response: jsonError("Authorization failed. Please try again.", { status: 500, code: "verification_failed" }) };
  }
}
