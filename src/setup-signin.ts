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
  SETUP_CLICK_EVENTS,
  SETUP_INSTALL_STORES,
  pollAttempt,
  readSetupId,
  reportSetup,
  sendSetupEvent,
  setupAppName,
  setupAppParam,
  setupSignInOn,
  startAttempt,
  takeEvent,
  type SetupClickEvent,
  type SetupDeps,
} from "./setup-id";
import { ga4Enabled, type WaitUntil } from "./ga4";
import type { Env } from "./types";
import { logConnectionSource } from "./connection-source";

/** SETUP_CLAIM.6 — "<attempt id>.<browser secret>", HttpOnly, this site's /authorize only, 30 minutes. */
export const SETUP_COOKIE = "kaption_setup";

export type SetupSignInEnv = Pick<Env, "OAUTH_KV" | "EPHEMERAL_STATE_SECRET" | "INTERNAL_API_KEY" | "PHONE_REF_SECRET" | "MCP_SETUP_ID" | "OAUTH_PROVIDER"> &
  Partial<Pick<Env, "GA4_MP_API_SECRET">>;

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
export async function startSetupSignIn(
  env: SetupSignInEnv,
  deps: SetupDeps,
  input: { setup?: unknown; oauthReqInfo?: unknown; ref?: unknown; lang?: unknown },
  waitUntil?: WaitUntil,
): Promise<StartAnswer> {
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
  // SETUP_KPI.5 — the page's click id (the relay put it on the page from the signed address) and language, kept with
  // the attempt for GA4 only.
  const extras = { ref: typeof input.ref === "string" ? input.ref : null, lang: typeof input.lang === "string" ? input.lang : null };
  const started = await startAttempt(deps, info, app, extras);
  if (!started) return { ok: false, status: 410, error: "setup_expired" };
  reportSetup({ env, waitUntil }, "signin_shown", null, { setupId: info.id, app, ...extras });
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
  waitUntil?: WaitUntil,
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
  // mcp-chatgpt-plugin.COLD.8 — started in ChatGPT, not on the website.
  const source = (await readSetupId(env.EPHEMERAL_STATE_SECRET, taken.setupId))?.plugin ? "chatgpt_plugin" : "website";
  try {
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      // mcp-connect-source.RELAY.1 — a setup-ID address: started on the website.
      metadata: { label: `WhatsApp ${accountRef.slice(0, 13)}`, lifetime: DEFAULT_CONNECTION_LIFETIME, setup: true, source },
      props: { accountRef, connectionLifetime: DEFAULT_CONNECTION_LIFETIME },
      request,
      scope: request.scope,
      userId: accountRef,
    });
    reportSetup({ env, waitUntil }, "oauth_completed", taken.via, taken.facts);
    logConnectionSource(source);
    return { ok: true, status: "done", redirectTo };
  } catch {
    console.error(`[setup] OAuth completion failed for ${sanitizeAccountRefForLog(accountRef)}`);
    return { ok: false, status: 500, error: "authorization_failed" };
  }
}

export type ClickAnswer = { ok: true; sent: boolean } | { ok: false; status: number; error: string };

/**
 * SETUP_KPI.6 — a click on the sign-in page (POST /authorize/setup/event, navigator.sendBeacon): an install button
 * (mcp_setup_install_click, store mac/windows/chrome/edge), Open Kaption (mcp_setup_open_kaption) or Approve in WhatsApp
 * Web (mcp_setup_approve_web_click), forwarded to GA4. Only those names; only from the browser that holds the attempt
 * (its HttpOnly cookie); a limited number per network address. Without GA4_MP_API_SECRET nothing is read or sent.
 */
export async function recordSetupClick(
  env: SetupSignInEnv,
  deps: SetupDeps,
  input: { name?: unknown; store?: unknown; attempt?: unknown },
  cookie: string | undefined,
  ip: string,
  waitUntil?: WaitUntil,
): Promise<ClickAnswer> {
  const name = typeof input.name === "string" && (SETUP_CLICK_EVENTS as readonly string[]).includes(input.name) ? (input.name as SetupClickEvent) : null;
  if (!name) return { ok: false, status: 400, error: "unknown_event" };
  let store: string | undefined;
  if (name === "mcp_setup_install_click") {
    if (typeof input.store !== "string" || !(SETUP_INSTALL_STORES as readonly string[]).includes(input.store)) {
      return { ok: false, status: 400, error: "unknown_store" };
    }
    store = input.store;
  }
  if (!ga4Enabled(env)) return { ok: true, sent: false };
  const limit = await takeEvent(deps.kv, ip);
  if (!limit.allowed) return { ok: false, status: 429, error: "rate_limited" };
  const [cookieAttempt, secret] = (cookie ?? "").split(".");
  if (!cookieAttempt || cookieAttempt !== input.attempt) return { ok: false, status: 403, error: "setup_expired" };
  const attempt = await pollAttempt(deps, cookieAttempt, secret, false);
  if (attempt.status === "expired") return { ok: false, status: 410, error: "setup_expired" };
  const { facts } = attempt;
  sendSetupEvent({ env, waitUntil }, name, facts, { setup_ref: facts.ref, lang: facts.lang, app: setupAppParam(facts.app), store });
  return { ok: true, sent: true };
}
