/**
 * mcp-connect-flow.SETUP_SIGNIN.6-7, SETUP_CLAIM.6 — the sign-in page's two calls, kept out of the Next route files so
 * the tests can drive them: start an attempt (the browser secret goes into an HttpOnly cookie), and poll it (an
 * approved attempt finishes the OAuth request for the approving phone, once).
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { hmacVerify, deriveAccountRef, sanitizeAccountRefForLog } from "./otp";
import { redirectDestination } from "./connect-code";
import { gateSignIn } from "./another-app";
import { DEFAULT_CONNECTION_LIFETIME } from "./connection-lifetime-options";
import {
  logSetup,
  pollAttempt,
  readSetupId,
  setupAppName,
  setupSignInOn,
  startAttempt,
  type SetupDeps,
} from "./setup-id";
import type { Env } from "./types";
import { logConnectionSource } from "./connection-source";

/** SETUP_CLAIM.6 — "<attempt id>.<browser secret>", HttpOnly, this site's /authorize only, 30 minutes. */
export const SETUP_COOKIE = "kaption_setup";

export type SetupSignInEnv = Pick<Env, "OAUTH_KV" | "EPHEMERAL_STATE_SECRET" | "INTERNAL_API_KEY" | "PHONE_REF_SECRET" | "MCP_SETUP_ID" | "OAUTH_PROVIDER">;

async function signedRequest(env: SetupSignInEnv, oauthReqInfo: unknown): Promise<AuthRequest | null> {
  if (typeof oauthReqInfo !== "string" || !oauthReqInfo) return null;
  const payload = await hmacVerify(oauthReqInfo, env.INTERNAL_API_KEY);
  if (!payload) return null;
  try {
    const request = JSON.parse(atob(payload)) as AuthRequest;
    return request?.clientId ? request : null;
  } catch {
    return null;
  }
}

/** SETUP_SIGNIN.1 — the page shows the setup screens for this ID (signed, not expired here, the gate on). */
export async function setupScreenFor(env: Pick<Env, "EPHEMERAL_STATE_SECRET" | "MCP_SETUP_ID">, raw: unknown): Promise<string | null> {
  const info = await readSetupId(env.EPHEMERAL_STATE_SECRET, raw);
  if (!info || !setupSignInOn(env.MCP_SETUP_ID, info)) return null;
  return info.id;
}

export type StartAnswer =
  | { ok: true; attempt: string; code: string; app: string; expiresAt: number; maskedOwner: string | null; cookie: string }
  | { ok: false; status: number; error: string };

/** SETUP_SIGNIN.7 — one attempt per opening of the page. */
export async function startSetupSignIn(env: SetupSignInEnv, deps: SetupDeps, input: { setup?: unknown; oauthReqInfo?: unknown }): Promise<StartAnswer> {
  const request = await signedRequest(env, input.oauthReqInfo);
  if (!request) return { ok: false, status: 400, error: "invalid_oauth_state" };
  const info = await readSetupId(env.EPHEMERAL_STATE_SECRET, input.setup);
  if (!info || !setupSignInOn(env.MCP_SETUP_ID, info)) return { ok: false, status: 404, error: "setup_expired" };
  // The app's name: where the sign-in returns (claude.ai → Claude), else the name it registered with.
  let registered: string | null = null;
  try {
    registered = (await env.OAUTH_PROVIDER.lookupClient(request.clientId))?.clientName ?? null;
  } catch {
    registered = null;
  }
  const app = setupAppName(redirectDestination(request.redirectUri), registered);
  const started = await startAttempt(deps, info, app);
  if (!started) return { ok: false, status: 410, error: "setup_expired" };
  logSetup("signin_shown");
  return {
    ok: true,
    attempt: started.attemptId,
    code: started.code,
    app: started.app,
    expiresAt: started.expiresAt,
    maskedOwner: started.maskedOwner,
    cookie: `${started.attemptId}.${started.browserSecret}`,
  };
}

export type PollAnswer =
  | { ok: true; status: "waiting" }
  | { ok: true; status: "done"; redirectTo: string }
  | { ok: false; status: number; error: string };

/** SETUP_SIGNIN.6, SETUP_CLAIM.6 — waiting, or (approved) the finished sign-in's redirect, once. */
export async function pollSetupSignIn(
  env: SetupSignInEnv,
  deps: SetupDeps,
  input: { attempt?: unknown; oauthReqInfo?: unknown },
  cookie: string | undefined,
): Promise<PollAnswer> {
  const [cookieAttempt, secret] = (cookie ?? "").split(".");
  if (!cookieAttempt || cookieAttempt !== input.attempt) return { ok: false, status: 403, error: "setup_expired" };
  const request = await signedRequest(env, input.oauthReqInfo);
  if (!request) return { ok: false, status: 400, error: "invalid_oauth_state" };
  const peek = await pollAttempt(deps, cookieAttempt, secret, false);
  if (peek.status === "expired") return { ok: false, status: 410, error: "setup_expired" };
  if (peek.status === "waiting") return { ok: true, status: "waiting" };
  // A website Kaption doesn't know never signs in through a setup ID (only the known AI apps' redirects).
  const gate = await gateSignIn(env, input.oauthReqInfo);
  if (gate?.kind !== "known") return { ok: false, status: 403, error: "another_app_unavailable" };
  const taken = await pollAttempt(deps, cookieAttempt, secret, true);
  if (taken.status !== "approved") return { ok: false, status: 410, error: "setup_expired" };
  const accountRef = await deriveAccountRef(taken.phone, env.PHONE_REF_SECRET);
  if (!accountRef) return { ok: false, status: 410, error: "setup_expired" };
  try {
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      // mcp-connect-source.RELAY.1 — a setup-ID address: started on the website.
      metadata: { label: `WhatsApp ${accountRef.slice(0, 13)}`, lifetime: DEFAULT_CONNECTION_LIFETIME, setup: true, source: "website" },
      props: { accountRef, connectionLifetime: DEFAULT_CONNECTION_LIFETIME },
      request,
      scope: request.scope,
      userId: accountRef,
    });
    logSetup("oauth_completed", taken.via);
    logConnectionSource("website");
    return { ok: true, status: "done", redirectTo };
  } catch {
    console.error(`[setup] OAuth completion failed for ${sanitizeAccountRefForLog(accountRef)}`);
    return { ok: false, status: 500, error: "authorization_failed" };
  }
}
