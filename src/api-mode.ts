/**
 * api-mode (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml, architecture note api-mode.architecture.md) —
 * Kaption's MCP tools for the user's own programs ("API apps"), owner numbers only (API_MODE_PHONES).
 *
 * An API app is an OAuth client of one account. It proves itself with a private key it keeps (private_key_jwt, RFC 7523)
 * or, for tools that cannot sign, a client secret; it gets access tokens that last minutes and are bound to a DPoP key
 * (RFC 9449), so a token read in flight or from a log cannot be replayed.
 *
 * Public routes (no CORS, api-mode.SECURITY.2):
 *   POST /api/v1/oauth/token              client_credentials → DPoP-bound access token
 *   GET  /api/v1/tools                    the tools this token may call
 *   POST /api/v1/tools/:name              call one (body = the tool's arguments)
 *   POST /api/v1/app-requests             a program asks for an app (no sign-in; rate limited per address)
 *   GET  /api/v1/app-requests/:id         poll: pending | approved {client_id} | denied | expired
 *   GET  /api/approve/:id                 redirect into Kaption's approval screen:
 *                                         https://web.whatsapp.com/#kaption-api-approve=<id> (the extension and the
 *                                         desktop app read that fragment and open the approval screen; a fragment is
 *                                         never sent to a server)
 * Management, with the extension's Kaption JWT (the same proof as /ext/connections; CORS for WhatsApp Web):
 *   GET    /ext/api-apps                  apps + the API access switch
 *   POST   /ext/api-apps                  create by hand (a secret is in this answer only)
 *   DELETE /ext/api-apps/:clientId        revoke
 *   GET|PUT /ext/api-apps/access          the API access switch
 *   GET    /ext/api-apps/audit            the audit log
 *   GET    /ext/api-apps/requests/:id     an app request, for the approval screen
 *   POST   /ext/api-apps/requests/:id     approve (with narrowing) or decline
 * The MCP tool create_api_app_link (relay-mcp.ts) makes a request bound to the calling account (createAppLink below).
 *
 * A call goes the same road as a Claude or ChatGPT call (executeApiTool): disabled gate, the account's usage ledger (the
 * single MCP counter, connection `api-<client id>`, app "API"), then the relay room and the user's own extension or
 * desktop app, which applies its send limits, private chats and plan checks.
 *
 * api-mode.SECURITY.4 — nothing here logs a request's headers or body: private keys, secrets, assertions, proofs, tokens
 * and their hashes never reach a log line, analytics event or error report. api-mode.EVENTS.1 — there are no webhooks.
 */
import type { Hono } from "hono";
import { b64url, assertionIssuer, sha256 } from "./api-crypto";
import {
  ACCESS_TOKEN_RE,
  API_LIMITS,
  CLIENT_ID_RE,
  REQUEST_ID_RE,
  buildRequest,
  requestStatus,
  type AppView,
  type AuditEntry,
  type CallAnswer,
  type CallInput,
  type CreateAnswer,
  type MintAnswer,
  type MintInput,
  type RequestRecord,
  type RequestStatus,
  type Scope,
} from "./api-keys";
import { isApiToolName, isReadOnlyTool, scopeNeeded, servedByAccount, toolsForToken } from "./api-tools";
import { DisabledGate, RefusedKpi } from "./disabled-gate";
import { MANAGE_TOOL_FEATURE, type ManageFeatures } from "./manage-kaption";
import { INLINE_FILE_TOOLS, scrubInlineMedia } from "./media-scrub";
import { deriveAccountRef, validateJwt } from "./otp";
import { gatePhoneWithAlias, manageFeaturesWithAlias, meteringPhoneWithAlias, relayWithAliasSettled } from "./phone-alias";
import { problem } from "./problem";
import { readSlidingCounter, writeSlidingCounter } from "./rate-limit";
import { routeToolCall } from "./tools";
import type { Env } from "./types";
import { hourOf, latencyBucket, outcomeOf, usageKind, type UsageCell } from "./usage";
import { ledgerFor, type CloudBegin } from "./usage-ledger";

export { isReadOnlyTool };

// ─── Flag (api-mode.FLAG) ───────────────────────────────────────────

/** api-mode.FLAG.1 — the relay's list of phones API mode is on for ("*" = everyone; unset or empty = nobody). */
export function apiModePhones(env: Pick<Env, "API_MODE_PHONES">): string[] {
  return String(env.API_MODE_PHONES ?? "")
    .split(",")
    .map((s) => s.trim().replace(/[^\d*]/g, ""))
    .filter(Boolean);
}

/** api-mode.FLAG.1 — is API mode on for this phone. */
export function apiModeOnForPhone(env: Pick<Env, "API_MODE_PHONES">, phone: string): boolean {
  const list = apiModePhones(env);
  const digits = phone.replace(/\D/g, "");
  return list.includes("*") || (!!digits && list.includes(digits));
}

/** api-mode.FLAG.2 — is API mode on for this account (a listed phone's account reference). */
export async function apiModeOnForAccount(env: Pick<Env, "API_MODE_PHONES" | "PHONE_REF_SECRET">, accountRef: string): Promise<boolean> {
  const list = apiModePhones(env);
  if (list.includes("*")) return true;
  for (const phone of list) {
    if ((await deriveAccountRef(phone, env.PHONE_REF_SECRET)) === accountRef) return true;
  }
  return false;
}

/**
 * api-mode.SCOPES.9 (owner 2026-12-04: "read-only first") — the phones whose API apps may also send and manage
 * (API_MODE_WRITE_PHONES, "*" = everyone; unset or empty = nobody). Every other account's apps can only read.
 */
export async function apiWriteOnForAccount(env: Pick<Env, "API_MODE_WRITE_PHONES" | "PHONE_REF_SECRET">, accountRef: string): Promise<boolean> {
  return apiModeOnForAccount({ API_MODE_PHONES: env.API_MODE_WRITE_PHONES, PHONE_REF_SECRET: env.PHONE_REF_SECRET }, accountRef);
}

/** api-mode.SCOPES.9 — the scopes this account's apps can be given. */
async function scopesAvailable(env: Env, accountRef: string): Promise<Scope[]> {
  return (await apiWriteOnForAccount(env, accountRef)) ? ["read", "send", "manage"] : ["read"];
}

/** api-mode.SCOPES.9 — a refusal when the scopes asked for go beyond what the account may give, else null. */
async function beyondAvailable(env: Env, accountRef: string, asked: unknown, fallback: readonly string[]) {
  const list = asked === undefined || asked === null ? fallback : Array.isArray(asked) ? asked : typeof asked === "string" ? asked.split(/[\s,]+/) : [];
  const available = await scopesAvailable(env, accountRef);
  if (list.some((s) => typeof s === "string" && s !== "" && !available.includes(s as Scope))) {
    return { status: 403, code: "scope_not_available", detail: "API apps can only read for now; sending and managing are not available yet." };
  }
  return null;
}

// ─── Storage (api-mode.STORE) ───────────────────────────────────────

/** api-mode.STORE.2 — KV maps a client id or a token-hash prefix to its account; the object decides validity. */
export const appIndex = (clientId: string) => `apiapp:${clientId}`;
export const tokenIndex = (tokenHash: string) => `apitok:${tokenHash.slice(0, 16)}`;

interface AppsObject {
  access(): Promise<{ on: boolean; changedAt: number | null }>;
  setAccess(on: boolean): Promise<{ on: boolean; changedAt: number }>;
  createApp(input: Record<string, unknown>): Promise<CreateAnswer>;
  approveRequest(request: RequestRecord, narrowing: Record<string, unknown>): Promise<CreateAnswer>;
  listApps(): Promise<AppView[]>;
  revokeApp(clientId: string): Promise<boolean>;
  mintToken(input: MintInput): Promise<MintAnswer>;
  authorizeCall(input: CallInput): Promise<CallAnswer>;
  finish(entry: AuditEntry): Promise<void>;
  auditLog(clientId?: string, limit?: number): Promise<AuditEntry[]>;
  openRequest(rec: RequestRecord): Promise<void>;
  readRequest(): Promise<{ request: RequestRecord; status: RequestStatus } | null>;
  claimRequest(accountRef: string): Promise<{ ok: true; request: RequestRecord } | { ok: false; code: "not_found" | "expired" | "decided" | "busy" }>;
  settleRequest(outcome: { approved: string } | { denied: true } | { release: true }): Promise<void>;
}

function objectNamed(env: Env, name: string): AppsObject {
  if (!env.API_KEYS) throw new Error("API apps store not bound");
  return env.API_KEYS.get(env.API_KEYS.idFromName(name)) as unknown as AppsObject;
}
/** api-mode.STORE.1 — the account's object. */
const appsFor = (env: Env, accountRef: string) => objectNamed(env, `keys:${accountRef}`);
/** api-mode.LINK.3 — one object per request, so it is approved at most once. */
const requestObject = (env: Env, id: string) => objectNamed(env, `apireq:${id}`);

// ─── Shared helpers ─────────────────────────────────────────────────

const MANAGE_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};
const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
/** api-mode.CALL.1 — tool calls are capped at this request body size. */
export const API_MAX_BODY_BYTES = 64 * 1024;
const FORM_MAX_BYTES = 16 * 1024;
const CANONICAL_ORIGIN = "https://mcp.kaptionai.com";
const API_ORIGINS = new Set([CANONICAL_ORIGIN, "https://mcp-ext.kaptionai.com"]);
/** api-mode.LINK.4 — where an approval link sends the user: WhatsApp Web, where Kaption opens the approval screen. */
export const APPROVE_TARGET = "https://web.whatsapp.com/#kaption-api-approve=";
const TOKEN_PATH = "/api/v1/oauth/token";
const DPOP_ALGS = 'algs="ES256 EdDSA"';

/** The origin links name: the host the caller used when it is one of Kaption's, else the canonical one. */
function publicOrigin(url: URL): string {
  return API_ORIGINS.has(url.origin) ? url.origin : CANONICAL_ORIGIN;
}

/** api-mode.IP.2 — the caller's address as Cloudflare saw it. */
function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ?? "";
}

/**
 * api-mode.SECURITY.1 — a token, secret or assertion in the query string. Such a request is refused and nothing in it is
 * used (it would end up in logs, proxies and browser history).
 */
export function credentialInUrl(url: URL): boolean {
  const names = /^(access_token|token|client_secret|client_assertion|assertion|api_?key|key|secret|dpop|authorization)$/i;
  if ([...url.searchParams.keys()].some((k) => names.test(k))) return true;
  const search = decodeURIComponent(url.search.replace(/\+/g, " "));
  return /ka[kt]_[A-Za-z0-9_-]{16,}/.test(search) || /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./.test(search);
}

/** api-mode.SECURITY.5 — HTTPS only (plain HTTP only on this machine, for development). */
function insecure(url: URL): boolean {
  return url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1";
}

/** api-mode.DPOP.5 — server nonces (off unless API_DPOP_NONCE is "on"): this 5-minute window's and the previous one. */
export async function dpopNonces(env: Pick<Env, "API_DPOP_NONCE" | "JWT_SECRET">, now: number): Promise<string[] | null> {
  if (env.API_DPOP_NONCE !== "on" || !env.JWT_SECRET) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const window = Math.floor(now / 300_000);
  const nonce = async (w: number) => b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`api-dpop-nonce:${w}`))).slice(0, 32);
  return [await nonce(window), await nonce(window - 1)];
}

/** The JWT's account, when API mode is on for its phone; else null (the routes then answer 404: FLAG.3). */
async function managingAccount(authorization: string | undefined, env: Env): Promise<string | null | "unauthorized"> {
  if (!authorization?.startsWith("Bearer ")) return "unauthorized";
  const phone = await validateJwt(env.JWT_SECRET, authorization.slice(7));
  if (!phone) return "unauthorized";
  if (!apiModeOnForPhone(env, phone)) return null;
  return deriveAccountRef(phone, env.PHONE_REF_SECRET);
}

const notFound = (headers: HeadersInit = {}) => problem({ status: 404, code: "not_found", detail: "Not found.", headers });

function unauthorized(headers: HeadersInit = {}): Response {
  return problem({
    status: 401,
    code: "invalid_token",
    detail: "Send the extension's Kaption JWT as a Bearer token.",
    headers: { ...headers, "WWW-Authenticate": 'Bearer realm="kaption-extension"' },
  });
}

async function readJsonObject(req: Request, max: number): Promise<Record<string, unknown> | "too_large" | null> {
  const raw = await req.text();
  if (raw.length > max) return "too_large";
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** KV index for a new app, kept while the app can work (api-mode.STORE.2). */
async function indexApp(env: Env, app: AppView, accountRef: string, now: number): Promise<void> {
  const ttl = app.expiresAt === null ? undefined : Math.max(60, Math.ceil((app.expiresAt - now) / 1000) + 3600);
  await env.OAUTH_KV.put(appIndex(app.clientId), accountRef, ttl ? { expirationTtl: ttl } : {});
}

// ─── App requests (api-mode.LINK) ───────────────────────────────────

export interface AppLink {
  request_id: string;
  approve_url: string;
  match_code: string;
  expires_in: number;
}

/** A per-key sliding limit in KV (abuse control for unauthenticated or MCP-made requests). */
async function overLimit(env: Env, key: string, limit: number, windowS: number, now: number): Promise<number | null> {
  const counter = await readSlidingCounter(env.OAUTH_KV, key, now);
  if (counter.count >= limit) return Math.max(1, Math.ceil(((counter.expiresAt ?? now + windowS * 1000) - now) / 1000));
  await writeSlidingCounter(env.OAUTH_KV, key, counter.count + 1, windowS, now);
  return null;
}

/** api-mode.LINK.2 — requests per address (programs) and per account (MCP links), per 10 minutes. */
export const REQUEST_LIMIT = { perWindow: 10, windowS: 600 } as const;

async function openRequest(
  env: Env,
  input: Record<string, unknown>,
  opts: { origin: "mcp" | "program"; boundAccount: string | null; linkOrigin: string; now: number },
): Promise<AppLink | { ok: false; status: number; code: string; detail: string }> {
  const rec = await buildRequest(input, { origin: opts.origin, boundAccount: opts.boundAccount, isToolName: isApiToolName, now: opts.now });
  if ("ok" in rec) return rec;
  await requestObject(env, rec.id).openRequest(rec);
  return {
    request_id: rec.id,
    approve_url: `${opts.linkOrigin}/api/approve/${rec.id}`,
    match_code: rec.matchCode,
    expires_in: Math.round(API_LIMITS.requestTtlMs / 1000),
  };
}

/**
 * api-mode.LINK.1, api-mode.LINK.4, api-mode.LINK.9, api-mode.KEYS.5 — the MCP tool create_api_app_link: a request bound to the calling account
 * (only it can approve it). It answers the URL and the match code, never a secret; public_key is a public JWK only.
 */
export async function createAppLink(
  env: Env,
  accountRef: string,
  args: Record<string, unknown>,
  now = Date.now(),
): Promise<AppLink | { ok: false; status: number; code: string; detail: string }> {
  if (!(await apiModeOnForAccount(env, accountRef))) return { ok: false, status: 403, code: "api_mode_off", detail: "API mode is not available for this account." };
  const retry = await overLimit(env, `apireq-acct:${accountRef}`, REQUEST_LIMIT.perWindow, REQUEST_LIMIT.windowS, now);
  if (retry !== null) return { ok: false, status: 429, code: "rate_limited", detail: `Too many approval links. Try again in ${retry} seconds.` };
  return openRequest(env, args, { origin: "mcp", boundAccount: accountRef, linkOrigin: CANONICAL_ORIGIN, now });
}

// ─── The call road (api-mode.CREDITS) ───────────────────────────────

export interface ApiCallDeps {
  execute: typeof executeApiTool;
  now: () => number;
  /** api-mode.CALL.10 — the account's MCP features (which gated tools its MCP serves). */
  features: (env: Env, accountRef: string) => Promise<ManageFeatures | null>;
}

const defaultFeatures = (env: Env, accountRef: string) => manageFeaturesWithAlias(env, accountRef, "api-mode").catch(() => null);

/**
 * api-mode.CREDITS.1-4, api-mode.CALL.7-9 — run one tool for the account the way a cloud MCP call runs: disabled gate, ledger
 * reservation, relay, record on connection `api-<client id>`, app "API". Answers the HTTP status and body.
 */
export async function executeApiTool(
  env: Env,
  accountRef: string,
  clientId: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown>; outcome: string }> {
  // api-mode.CREDITS.4 — while the overage meter is on, API calls are not metered yet: refuse rather than run free.
  if (env.MCP_OVERAGE_LEDGER === "on") {
    return { status: 503, outcome: "refused", body: { ok: false, code: "metering_unavailable", detail: "API calls are paused while metering is being set up." } };
  }
  const routed = routeToolCall(tool, args);
  const started = Date.now();
  const kind = usageKind(routed.method, routed.params);
  let failure: unknown = null;
  let reservation: string | null = null;
  const ledgerOn = env.USAGE_LEDGER_ENABLED !== "off" && !!env.USAGE_LEDGER;
  try {
    // api-mode.CREDITS.3 — a blocked account's call is refused like its Claude and ChatGPT calls.
    const gate = new DisabledGate({ env, phone: () => gatePhoneWithAlias(env, accountRef) });
    const disabled = await gate.refusal(tool).catch(() => null);
    if (disabled) {
      failure = { code: "refused" };
      // mcp-usage-ledger.NO_ACCESS.9 — counted as "refused: plan disabled" (API mode is a road of its own).
      void new RefusedKpi({ env }).send({ phone: gate.phone, tool, client: "api", road: "api" });
      return { status: 403, outcome: "refused", body: { ok: false, code: "account_disabled", detail: disabled } };
    }
    // api-mode.CREDITS.1-2 — the account's ledger reserves the call (credits priced as the extension's call) and
    // refuses it past the plan's number, exactly as for a cloud MCP call.
    if (ledgerOn) {
      try {
        const phone = await meteringPhoneWithAlias(env, accountRef);
        if (phone) {
          const actionId = `api:${crypto.randomUUID()}`;
          const begin = (await ledgerFor(env, accountRef).cloudBegin({ phone, actionId, tool: routed.method, kind, accountRef })) as CloudBegin;
          if (begin.state === "refused") {
            failure = { code: "refused" };
            const message = begin.plan?.message ?? "This account has used its Kaption credits for this period.";
            return { status: 429, outcome: "refused", body: { ok: false, code: "credits_exhausted", detail: message } };
          }
          reservation = begin.reserved ? actionId : null;
        }
      } catch (error) {
        // mcp-usage-ledger.SINGLE.5 — a ledger failure never refuses a call.
        console.error("[api-mode] ledger gate failed:", error instanceof Error ? error.message : error);
      }
    }
    try {
      // api-mode.SCOPES.7, api-mode.SCOPES.8, api-mode.LIMITS.2 — the user's own extension or desktop app runs the call as an MCP
      // call: "Connected AI can send messages", the send limits and hidden private chats apply there, unchanged.
      const cleanArgs = JSON.parse(JSON.stringify(routed.params));
      let result = await relayWithAliasSettled(env, accountRef, routed.method, cleanArgs, isReadOnlyTool(tool) ? { resume: { retry: true } } : {});
      // api-mode.CALL.7 — inline media removed except for the file tools.
      if (!INLINE_FILE_TOOLS.has(tool)) result = scrubInlineMedia(result);
      return { status: 200, outcome: "ok", body: { ok: true, tool, result } };
    } catch (error) {
      failure = error ?? new Error("Tool call failed");
      if (reservation) {
        await ledgerFor(env, accountRef)
          .use({ change: "refund", path: "cloud", actionIds: [reservation], limit: null, enforce: false })
          .catch(() => undefined);
        reservation = null;
      }
      const outcome = outcomeOf(failure);
      const message = error instanceof Error ? error.message : String(error);
      if (outcome === "offline") {
        return { status: 503, outcome, body: { ok: false, code: "whatsapp_offline", detail: "Kaption is not connected: open WhatsApp with Kaption (extension or desktop app) on this account." } };
      }
      if (outcome === "timeout") return { status: 504, outcome, body: { ok: false, code: "timeout", detail: "The call took too long." } };
      if (outcome === "refused") return { status: 429, outcome, body: { ok: false, code: "plan_limit", detail: message } };
      return { status: 502, outcome, body: { ok: false, code: "tool_error", detail: message.slice(0, 500) } };
    }
  } finally {
    // api-mode.CREDITS.1, mcp-usage-accounting.RECORD.1 — every call is counted in the account's ledger, on its app.
    if (ledgerOn) {
      const cell: UsageCell = {
        hour: hourOf(started),
        path: "cloud",
        connection: `api-${clientId}`,
        app: "API",
        tool: routed.method,
        kind,
        outcome: outcomeOf(failure),
        latency: latencyBucket(Date.now() - started),
        calls: 1,
        repeats: 0,
      };
      await ledgerFor(env, accountRef)
        .record([cell], { accountTag: accountRef, ...(reservation ? { reservation } : {}) })
        .catch((error: unknown) => console.error("[api-mode] record failed:", error instanceof Error ? error.message : error));
    }
  }
}

// ─── Token endpoint (api-mode.TOKEN) ────────────────────────────────

const JWT_BEARER = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** api-mode.TOKEN.8, api-mode.TOKEN.11 — an RFC 6749 §5.2 error answer, never cached. */
function oauthError(status: number, error: string, description: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "Content-Type": "application/json", ...NO_STORE, ...extra },
  });
}

/** api-mode.TOKEN.4 — client_id:client_secret from HTTP Basic (form-encoded per RFC 6749 §2.3.1), or null. */
function basicCredentials(header: string | null): { clientId: string; secret: string } | null | "malformed" {
  if (!header || !/^Basic /i.test(header)) return null;
  try {
    const decoded = atob(header.slice(6).trim());
    const colon = decoded.indexOf(":");
    if (colon < 0) return "malformed";
    const unform = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
    return { clientId: unform(decoded.slice(0, colon)), secret: unform(decoded.slice(colon + 1)) };
  } catch {
    return "malformed";
  }
}

async function handleToken(req: Request, env: Env, now: () => number): Promise<Response> {
  const url = new URL(req.url);
  // api-mode.SECURITY.1 — nothing in a URL is used as a credential.
  if (credentialInUrl(url)) return oauthError(400, "credential_in_url", "Send credentials in the form body or headers, never in the URL.");
  if (insecure(url)) return oauthError(400, "invalid_request", "Use HTTPS.");
  if (!(req.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return oauthError(400, "invalid_request", "Send the token request as application/x-www-form-urlencoded.");
  }
  const raw = await req.text();
  if (raw.length > FORM_MAX_BYTES) return oauthError(400, "invalid_request", "The token request is too large.");
  const form = new URLSearchParams(raw);
  // api-mode.TOKEN.1
  if (form.get("grant_type") !== "client_credentials") return oauthError(400, "unsupported_grant_type", "Only grant_type=client_credentials is supported.");

  const basic = basicCredentials(req.headers.get("Authorization"));
  if (basic === "malformed") return oauthError(400, "invalid_request", "Malformed Basic credentials.");
  const assertion = form.get("client_assertion");
  const postSecret = form.get("client_secret");
  const methods = [basic ? 1 : 0, assertion ? 1 : 0, postSecret ? 1 : 0].reduce((a, b) => a + b, 0);
  const basicChallenge: Record<string, string> = basic ? { "WWW-Authenticate": 'Basic realm="kaption-api"' } : {};
  const invalidClient = () => oauthError(401, "invalid_client", "Client authentication failed.", basicChallenge);
  if (methods !== 1) return oauthError(400, "invalid_request", "Use exactly one client authentication method.");
  if (assertion && form.get("client_assertion_type") !== JWT_BEARER) {
    return oauthError(400, "invalid_request", `client_assertion_type must be ${JWT_BEARER}.`);
  }
  const formClientId = form.get("client_id");
  const clientId = basic?.clientId ?? (assertion ? assertionIssuer(assertion) : formClientId);
  if (!clientId || !CLIENT_ID_RE.test(clientId) || (formClientId && formClientId !== clientId)) return invalidClient();

  // api-mode.STORE.2 — the client id finds its account; the account's object decides.
  const accountRef = await env.OAUTH_KV.get(appIndex(clientId));
  if (!accountRef) return invalidClient();
  const dpop = req.headers.get("DPoP");
  if (dpop && dpop.includes(",")) return oauthError(400, "invalid_dpop_proof", "Send exactly one DPoP proof.");
  const t = now();
  const nonces = await dpopNonces(env, t);
  const answer = await appsFor(env, accountRef).mintToken({
    clientId,
    assertion,
    secret: basic?.secret ?? postSecret,
    dpop,
    url: `${url.origin}${url.pathname}`,
    // api-mode.TOKEN.2 — aud is the token endpoint's URL (as called, or the canonical one).
    audiences: [...new Set([`${url.origin}${TOKEN_PATH}`, `${CANONICAL_ORIGIN}${TOKEN_PATH}`])],
    ip: clientIp(req),
    scope: form.get("scope"),
    flagOn: await apiModeOnForAccount(env, accountRef),
    nonces,
  });
  if (!answer.ok) {
    const extra: Record<string, string> = {};
    if (answer.status === 401) Object.assign(extra, basicChallenge);
    if (answer.retryAfter) extra["Retry-After"] = String(answer.retryAfter);
    if (answer.error === "use_dpop_nonce" && nonces) extra["DPoP-Nonce"] = nonces[0];
    return oauthError(answer.status, answer.error, answer.description, extra);
  }
  // api-mode.CREDITS.6 — token requests are not charged (nothing reaches the ledger here).
  // api-mode.STORE.2 — the token's hash prefix finds its account while the token lives.
  await env.OAUTH_KV.put(tokenIndex(answer.tokenHash), accountRef, { expirationTtl: Math.max(60, answer.expiresIn + 60) });
  // api-mode.TOKEN.8 — no refresh token, never cached.
  return new Response(
    JSON.stringify({ access_token: answer.accessToken, token_type: answer.tokenType, expires_in: answer.expiresIn, scope: answer.scope }),
    { status: 200, headers: { "Content-Type": "application/json", ...NO_STORE, ...(nonces ? { "DPoP-Nonce": nonces[0] } : {}) } },
  );
}

// ─── Tool calls (api-mode.CALL, DPOP) ───────────────────────────────

type Caller = { accountRef: string; clientId: string; scopes: Scope[]; tools: string[] };

/** api-mode.DPOP.2, api-mode.CALL.3 — the refusal as an RFC 9457 problem with the matching WWW-Authenticate challenge. */
function callRefusal(answer: { status: number; code: string; detail: string; retryAfter?: number; dpopError?: string }, nonce?: string): Response {
  const headers: Record<string, string> = { ...NO_STORE };
  if (answer.status === 401) headers["WWW-Authenticate"] = `DPoP error="${answer.dpopError ?? "invalid_token"}", ${DPOP_ALGS}`;
  if (answer.retryAfter) headers["Retry-After"] = String(answer.retryAfter);
  if (answer.dpopError === "use_dpop_nonce" && nonce) headers["DPoP-Nonce"] = nonce;
  return problem({ status: answer.status, code: answer.code, detail: answer.detail, headers });
}

const INVALID_TOKEN = { status: 401, code: "invalid_token", detail: "The access token is missing, invalid or expired. Mint a new one.", dpopError: "invalid_token" };

/**
 * api-mode.CALL.3-4, api-mode.DPOP.1-3 — the token's account and app, after the token, the proof, the flag, the switch, the
 * address, the scope and the rate limit (in that order, inside the account's object), or a refusal.
 */
async function authorizeRequest(req: Request, env: Env, tool: string, needs: Scope, now: number): Promise<Caller | Response> {
  const url = new URL(req.url);
  if (credentialInUrl(url)) {
    return problem({ status: 400, code: "credential_in_url", detail: "Send the token in the Authorization header and the proof in the DPoP header, never in the URL.", headers: NO_STORE });
  }
  if (insecure(url)) return problem({ status: 400, code: "https_required", detail: "Use HTTPS.", headers: NO_STORE });
  const auth = /^(DPoP|Bearer) +(\S+)$/i.exec(req.headers.get("Authorization") ?? "");
  const token = auth?.[2] ?? "";
  if (!auth || !ACCESS_TOKEN_RE.test(token)) return callRefusal(INVALID_TOKEN);
  const digest = await sha256(token);
  const tokenHash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  const accountRef = await env.OAUTH_KV.get(tokenIndex(tokenHash));
  if (!accountRef) return callRefusal(INVALID_TOKEN);
  const dpop = req.headers.get("DPoP");
  const nonces = await dpopNonces(env, now);
  const answer = await appsFor(env, accountRef).authorizeCall({
    tokenHash,
    ath: b64url(digest),
    scheme: auth[1].toLowerCase() === "dpop" ? "DPoP" : "Bearer",
    dpop: dpop && !dpop.includes(",") ? dpop : null,
    method: req.method,
    url: `${url.origin}${url.pathname}`,
    ip: clientIp(req),
    tool,
    needs,
    flagOn: await apiModeOnForAccount(env, accountRef),
    writeOn: await apiWriteOnForAccount(env, accountRef),
    nonces,
  });
  if (!answer.ok) return callRefusal(answer, nonces?.[0]);
  return { accountRef, clientId: answer.clientId, scopes: answer.scopes, tools: answer.tools };
}

// ─── Routes ─────────────────────────────────────────────────────────

export function registerApiModeRoutes(app: Hono<{ Bindings: Env }>, deps: Partial<ApiCallDeps> = {}): void {
  const execute = deps.execute ?? executeApiTool;
  const now = deps.now ?? Date.now;
  const features = deps.features ?? defaultFeatures;

  for (const path of ["/ext/api-apps", "/ext/api-apps/access", "/ext/api-apps/audit", "/ext/api-apps/requests/:id", "/ext/api-apps/:id"]) {
    app.options(path, () => new Response(null, { status: 204, headers: MANAGE_CORS }));
  }

  /** The managing account of a /ext/api-apps request, or its refusal (401 without a JWT, 404 outside the flag). */
  const manage = async (authorization: string | undefined, env: Env): Promise<string | Response> => {
    const account = await managingAccount(authorization, env);
    if (account === "unauthorized") return unauthorized(MANAGE_CORS);
    if (!account) return notFound(MANAGE_CORS);
    return account;
  };
  const manageProblem = (a: { status: number; code: string; detail: string }) =>
    problem({ status: a.status, code: a.code, detail: a.detail, headers: { ...MANAGE_CORS, ...NO_STORE } });

  // api-mode.LIST.1-2, api-mode.SWITCH.1
  app.get("/ext/api-apps", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const apps = appsFor(c.env, account);
    return c.json({ apps: await apps.listApps(), access: await apps.access(), scopesAvailable: await scopesAvailable(c.env, account) }, 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.SWITCH.1
  app.get("/ext/api-apps/access", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    return c.json({ ...(await appsFor(c.env, account).access()), scopesAvailable: await scopesAvailable(c.env, account) }, 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.SWITCH.2-3 — only Kaption (the extension's JWT) turns it on or off; no MCP tool or API call can.
  app.put("/ext/api-apps/access", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const body = await readJsonObject(c.req.raw, FORM_MAX_BYTES);
    if (!body || body === "too_large" || typeof body.on !== "boolean") {
      return manageProblem({ status: 400, code: "invalid_json", detail: 'Send {"on": true} or {"on": false}.' });
    }
    return c.json(await appsFor(c.env, account).setAccess(body.on), 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.CREATE.1-4, api-mode.APP.1-7 — create by hand.
  app.post("/ext/api-apps", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const body = await readJsonObject(c.req.raw, FORM_MAX_BYTES);
    if (!body || body === "too_large") return manageProblem({ status: 400, code: "invalid_json", detail: "Send the app's settings as a JSON object." });
    const beyond = await beyondAvailable(c.env, account, body.scopes, ["read"]);
    if (beyond) return manageProblem(beyond);
    const answer = await appsFor(c.env, account).createApp(body);
    if (!answer.ok) return manageProblem(answer);
    await indexApp(c.env, answer.app, account, now());
    // api-mode.APP.4 — a secret is shown once, never cached.
    return c.json(
      {
        app: answer.app,
        ...(answer.clientSecret
          ? { clientSecret: answer.clientSecret, note: "Copy this secret now: Kaption keeps only a fingerprint of it and cannot show it again." }
          : {}),
      },
      201,
      { ...MANAGE_CORS, ...NO_STORE },
    );
  });

  // api-mode.AUDIT.3
  app.get("/ext/api-apps/audit", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const clientId = c.req.query("app") || undefined;
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit")) || 200));
    return c.json({ entries: await appsFor(c.env, account).auditLog(clientId, limit) }, 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.LINK.4-5 — the request, for the approval screen (only the account a bound request names can see it).
  app.get("/ext/api-apps/requests/:id", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const id = c.req.param("id");
    if (!REQUEST_ID_RE.test(id)) return notFound(MANAGE_CORS);
    const found = await requestObject(c.env, id).readRequest();
    if (!found || (found.request.boundAccount !== null && found.request.boundAccount !== account)) return notFound(MANAGE_CORS);
    const r = found.request;
    return c.json(
      {
        id: r.id,
        name: r.name,
        origin: r.origin,
        matchCode: r.matchCode,
        scopes: r.scopes,
        tools: r.tools,
        lifetime: r.lifetime,
        session: r.session,
        where: r.where,
        hasPublicKey: r.jwk !== null,
        keyThumbprint: r.jkt,
        status: found.status,
        expiresIn: Math.max(0, Math.round((r.expiresAt - now()) / 1000)),
        accessOn: (await appsFor(c.env, account).access()).on,
        scopesAvailable: await scopesAvailable(c.env, account),
      },
      200,
      { ...MANAGE_CORS, ...NO_STORE },
    );
  });

  // api-mode.LINK.6-8 — approve (narrowing only) or decline; one decision per request.
  app.post("/ext/api-apps/requests/:id", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const id = c.req.param("id");
    if (!REQUEST_ID_RE.test(id)) return notFound(MANAGE_CORS);
    const body = await readJsonObject(c.req.raw, FORM_MAX_BYTES);
    if (!body || body === "too_large" || (body.decision !== "approve" && body.decision !== "decline")) {
      return manageProblem({ status: 400, code: "invalid_json", detail: 'Send {"decision": "approve" | "decline", ...narrowing}.' });
    }
    const request = requestObject(c.env, id);
    const claim = await request.claimRequest(account);
    if (!claim.ok) {
      if (claim.code === "not_found") return notFound(MANAGE_CORS);
      if (claim.code === "expired") return manageProblem({ status: 410, code: "request_expired", detail: "This approval link has expired." });
      if (claim.code === "decided") return manageProblem({ status: 409, code: "request_decided", detail: "This request was already approved or declined." });
      return manageProblem({ status: 409, code: "request_busy", detail: "This request is being approved elsewhere." });
    }
    if (body.decision === "decline") {
      await request.settleRequest({ denied: true });
      return c.json({ status: "denied" }, 200, { ...MANAGE_CORS, ...NO_STORE });
    }
    const { decision: _decision, ...narrowing } = body;
    const beyond = await beyondAvailable(c.env, account, narrowing.scopes, claim.request.scopes);
    if (beyond) {
      await request.settleRequest({ release: true });
      return manageProblem(beyond);
    }
    const answer = await appsFor(c.env, account).approveRequest(claim.request, narrowing);
    if (!answer.ok) {
      await request.settleRequest({ release: true });
      return manageProblem(answer);
    }
    await indexApp(c.env, answer.app, account, now());
    await request.settleRequest({ approved: answer.app.clientId });
    return c.json({ status: "approved", app: answer.app }, 201, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.REVOKE.1-3
  app.delete("/ext/api-apps/:id", async (c) => {
    const account = await manage(c.req.header("Authorization"), c.env);
    if (account instanceof Response) return account;
    const id = c.req.param("id");
    if (!CLIENT_ID_RE.test(id)) return manageProblem({ status: 400, code: "invalid_client_id", detail: "Invalid client id." });
    if (!(await appsFor(c.env, account).revokeApp(id))) return notFound(MANAGE_CORS);
    // REVOKE.2 — the object already refuses it; the index goes too (only if it is this account's).
    if ((await c.env.OAUTH_KV.get(appIndex(id))) === account) await c.env.OAUTH_KV.delete(appIndex(id));
    return c.json({ ok: true }, 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // ─── Public routes: no CORS headers (api-mode.SECURITY.2) ──────

  // api-mode.TOKEN.1-13
  app.post(TOKEN_PATH, (c) => handleToken(c.req.raw, c.env, now));

  // api-mode.LINK.2-3 — a program asks for an app.
  app.post("/api/v1/app-requests", async (c) => {
    // api-mode.FLAG.1 — with API mode on for nobody the route does not exist.
    if (apiModePhones(c.env).length === 0) return notFound();
    const url = new URL(c.req.url);
    if (credentialInUrl(url)) return problem({ status: 400, code: "credential_in_url", detail: "Never put a credential in a URL.", headers: NO_STORE });
    if (insecure(url)) return problem({ status: 400, code: "https_required", detail: "Use HTTPS.", headers: NO_STORE });
    const t = now();
    const retry = await overLimit(c.env, `apireq-ip:${clientIp(c.req.raw) || "unknown"}`, REQUEST_LIMIT.perWindow, REQUEST_LIMIT.windowS, t);
    if (retry !== null) {
      return problem({ status: 429, code: "rate_limited", detail: "Too many app requests from this address.", headers: { ...NO_STORE, "Retry-After": String(retry) } });
    }
    const body = await readJsonObject(c.req.raw, FORM_MAX_BYTES);
    if (!body || body === "too_large") return problem({ status: 400, code: "invalid_json", detail: "Send the request as a JSON object.", headers: NO_STORE });
    const link = await openRequest(c.env, body, { origin: "program", boundAccount: null, linkOrigin: publicOrigin(url), now: t });
    if ("ok" in link) return problem({ status: link.status, code: link.code, detail: link.detail, headers: NO_STORE });
    return c.json({ ...link, poll_url: `${publicOrigin(url)}/api/v1/app-requests/${link.request_id}`, interval: 5 }, 201, NO_STORE);
  });

  // api-mode.LINK.2, api-mode.LINK.7 — the waiting program's poll: only the client id ever comes back.
  app.get("/api/v1/app-requests/:id", async (c) => {
    if (apiModePhones(c.env).length === 0) return notFound();
    const id = c.req.param("id");
    if (!REQUEST_ID_RE.test(id)) return notFound(NO_STORE);
    const found = await requestObject(c.env, id).readRequest();
    if (!found) return notFound(NO_STORE);
    const status = requestStatus(found.request, now());
    if (status === "approved") return c.json({ status, client_id: found.request.clientId }, 200, NO_STORE);
    if (status === "pending") return c.json({ status, expires_in: Math.max(0, Math.round((found.request.expiresAt - now()) / 1000)) }, 200, NO_STORE);
    return c.json({ status }, 200, NO_STORE);
  });

  // api-mode.LINK.4 — the approval link opens Kaption's approval screen in WhatsApp Web (the fragment stays in the browser).
  app.get("/api/approve/:id", (c) => {
    if (apiModePhones(c.env).length === 0) return notFound();
    const id = c.req.param("id");
    if (!REQUEST_ID_RE.test(id)) return notFound();
    return new Response(null, { status: 302, headers: { Location: `${APPROVE_TARGET}${id}`, ...NO_STORE, "Referrer-Policy": "no-referrer" } });
  });

  // api-mode.CALL.5 — the tools this token may call.
  app.get("/api/v1/tools", async (c) => {
    const caller = await authorizeRequest(c.req.raw, c.env, "", "read", now());
    if (caller instanceof Response) return caller;
    const tools = toolsForToken(await features(c.env, caller.accountRef), caller.scopes, caller.tools);
    return c.json({ tools }, 200, NO_STORE);
  });

  // api-mode.CALL.1-10 — call one tool.
  app.post("/api/v1/tools/:name", async (c) => {
    const tool = c.req.param("name");
    // api-mode.CALL.10 — a tool the account's MCP does not serve answers 404 after the token is checked (it is then
    // authorized as the tool list, so it is neither rate counted nor charged).
    let known = isApiToolName(tool);
    let accountFeatures: ManageFeatures | null | undefined;
    const caller = await (async () => {
      if (!known) return authorizeRequest(c.req.raw, c.env, "", "read", now());
      if (MANAGE_TOOL_FEATURE[tool]) {
        // The gated tools need the account's features; the token's account is found first, without spending the proof.
        const probe = await accountOfToken(c.req.raw, c.env);
        accountFeatures = probe ? await features(c.env, probe) : null;
        known = servedByAccount(tool, accountFeatures);
        if (!known) return authorizeRequest(c.req.raw, c.env, "", "read", now());
      }
      return authorizeRequest(c.req.raw, c.env, tool, scopeNeeded(tool), now());
    })();
    if (caller instanceof Response) return caller;
    if (!known) {
      return problem({ status: 404, code: "unknown_tool", detail: `API mode does not serve ${tool.slice(0, 64)} for this account. GET /api/v1/tools lists what it serves.`, headers: NO_STORE });
    }
    const ip = clientIp(c.req.raw);
    const apps = appsFor(c.env, caller.accountRef);
    const body = await readJsonObject(c.req.raw, API_MAX_BODY_BYTES);
    if (body === "too_large") {
      await apps.finish({ at: now(), clientId: caller.clientId, tool, outcome: "invalid_request", ip, ms: 0 });
      return problem({ status: 413, code: "body_too_large", detail: "The arguments are too large (64 KB at most).", headers: NO_STORE });
    }
    if (!body) {
      await apps.finish({ at: now(), clientId: caller.clientId, tool, outcome: "invalid_request", ip, ms: 0 });
      return problem({ status: 400, code: "invalid_json", detail: "Send the tool's arguments as a JSON object.", headers: NO_STORE });
    }
    const started = now();
    const answer = await execute(c.env, caller.accountRef, caller.clientId, tool, body);
    // api-mode.AUDIT.1 — who, what, from where, how it went, how long: never the arguments or the answer.
    await apps.finish({ at: started, clientId: caller.clientId, tool, outcome: answer.outcome, ip, ms: Math.max(0, now() - started) });
    return c.json(answer.body, answer.status as 200, NO_STORE);
  });
}

/** The account a well-formed token's hash prefix points at (no validity decided here), or null. */
async function accountOfToken(req: Request, env: Env): Promise<string | null> {
  const token = /^(?:DPoP|Bearer) +(\S+)$/i.exec(req.headers.get("Authorization") ?? "")?.[1] ?? "";
  if (!ACCESS_TOKEN_RE.test(token)) return null;
  const digest = await sha256(token);
  return env.OAUTH_KV.get(tokenIndex(Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")));
}
