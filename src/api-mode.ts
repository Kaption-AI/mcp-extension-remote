/**
 * api-mode (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — Kaption's tools over plain HTTPS with an API
 * key, for people who want to call them from their own code instead of through Claude or ChatGPT.
 *
 * Keys are managed with the extension's Kaption JWT (the same proof /ext/connections takes):
 *   POST   /ext/api-keys             create (the secret is in this answer only)
 *   GET    /ext/api-keys             list
 *   GET    /ext/api-keys/audit       the calls made with the account's keys
 *   DELETE /ext/api-keys/:id         revoke
 * Keys call tools:
 *   GET    /api/v1/tools             the tools this key may call
 *   POST   /api/v1/tools/:name       call one (body = the tool's arguments as JSON)
 *
 * A call goes through the same road as a Claude or ChatGPT call: the disabled-account gate, the account's usage ledger
 * (the single MCP counter: reserved, refused past the plan, recorded on connection `api-<keyId>`), then the relay room
 * and the user's own extension or desktop app, which applies its own send limits and plan checks.
 */
import type { Hono } from "hono";
import { API_TOOLS, parseToken, scopeFor, type AuditEntry, type CreateInput, type Scope } from "./api-keys";
import { DisabledGate } from "./disabled-gate";
import { INLINE_FILE_TOOLS, scrubInlineMedia } from "./media-scrub";
import { deriveAccountRef, validateJwt } from "./otp";
import { meteringPhoneWithAlias, relayWithAliasSettled } from "./phone-alias";
import { problem } from "./problem";
import { TOOLS, routeToolCall } from "./tools";
import type { Env } from "./types";
import { hourOf, latencyBucket, outcomeOf, usageKind, type UsageCell } from "./usage";
import { ledgerFor, type CloudBegin } from "./usage-ledger";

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

const keyIndex = (keyId: string) => `apikey:${keyId}`;

/** The account's ApiKeys object (api-mode.STORE.1). */
function keysFor(env: Env, accountRef: string) {
  if (!env.API_KEYS) throw new Error("API keys store not bound");
  return env.API_KEYS.get(env.API_KEYS.idFromName(`keys:${accountRef}`)) as unknown as {
    create(input: CreateInput): Promise<import("./api-keys").CreateAnswer>;
    list(): Promise<import("./api-keys").ApiKeyView[]>;
    revoke(id: string): Promise<boolean>;
    authorize(input: { keyId: string; secret: string; ip: string; tool: string; needs: Scope }): Promise<import("./api-keys").AuthorizeAnswer>;
    finish(entry: AuditEntry): Promise<void>;
    auditLog(keyId?: string, limit?: number): Promise<AuditEntry[]>;
  };
}

/** api-mode.SCOPES.2 — the tool's own read-only annotation. */
export function isReadOnlyTool(name: string): boolean {
  return TOOLS.find((t) => t.name === name)?.annotations?.readOnlyHint === true;
}

const MANAGE_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};
const NO_STORE = { "Cache-Control": "no-store" };
/** api-mode.CALL.1 — tool calls are capped at this request body size. */
export const API_MAX_BODY_BYTES = 64 * 1024;

/** The JWT's account, when API mode is on for its phone; else null (the routes then answer 404: FLAG.3). */
async function managingAccount(authorization: string | undefined, env: Env): Promise<string | null | "unauthorized"> {
  if (!authorization?.startsWith("Bearer ")) return "unauthorized";
  const phone = await validateJwt(env.JWT_SECRET, authorization.slice(7));
  if (!phone) return "unauthorized";
  if (!apiModeOnForPhone(env, phone)) return null;
  return deriveAccountRef(phone, env.PHONE_REF_SECRET);
}

function notFound(headers: HeadersInit = {}): Response {
  return problem({ status: 404, code: "not_found", detail: "Not found.", headers });
}

function unauthorized(headers: HeadersInit = {}): Response {
  return problem({
    status: 401,
    code: "invalid_token",
    detail: "Send the extension's Kaption JWT as a Bearer token.",
    headers: { ...headers, "WWW-Authenticate": 'Bearer realm="kaption-extension"' },
  });
}

/** api-mode.IP.2 — the caller's address as Cloudflare saw it. */
function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ?? "";
}

/**
 * api-mode.CALL.2, SECURITY.1 — the key from `Authorization: Bearer` or `X-API-Key`. A key in the URL is refused (it
 * would end up in logs and browser history).
 */
function presentedKey(req: Request): { token: string | null; inUrl: boolean } {
  const url = new URL(req.url);
  const inUrl = [...url.searchParams.keys()].some((k) => /^(api_?key|key|token|access_token)$/i.test(k)) || /kak_[A-Za-z0-9]{16}_/.test(url.search);
  const auth = req.headers.get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : req.headers.get("X-API-Key")?.trim() ?? null;
  return { token: token || null, inUrl };
}

export interface ApiCallDeps {
  execute: typeof executeApiTool;
  now: () => number;
}

/**
 * api-mode.CREDITS.1-4, CALL.7-9 — run one tool for the account the way a cloud MCP call runs: disabled gate, ledger
 * reservation, relay, record. Answers the HTTP status and body.
 */
export async function executeApiTool(
  env: Env,
  accountRef: string,
  keyId: string,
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
    const gate = new DisabledGate({ env, phone: () => meteringPhoneWithAlias(env, accountRef) });
    const disabled = await gate.refusal(tool).catch(() => null);
    if (disabled) {
      failure = { code: "refused" };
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
      const cleanArgs = JSON.parse(JSON.stringify(routed.params));
      let result = await relayWithAliasSettled(env, accountRef, routed.method, cleanArgs, isReadOnlyTool(tool) ? { resume: { retry: true } } : {});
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
    // api-mode.CREDITS.1, mcp-usage-accounting.RECORD.1 — every call is counted in the account's ledger, on its key.
    if (ledgerOn) {
      const cell: UsageCell = {
        hour: hourOf(started),
        path: "cloud",
        connection: `api-${keyId}`,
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

/** The key's account, or a refusal (api-mode.CALL.2-3, FLAG.2). */
async function callingAccount(req: Request, env: Env): Promise<{ accountRef: string; keyId: string; secret: string } | Response> {
  const { token, inUrl } = presentedKey(req);
  if (inUrl) {
    return problem({ status: 400, code: "key_in_url", detail: "Send the API key in the Authorization or X-API-Key header, never in the URL.", headers: NO_STORE });
  }
  const invalid = problem({
    status: 401,
    code: "invalid_key",
    detail: "The API key is missing, invalid, expired or revoked.",
    headers: { ...NO_STORE, "WWW-Authenticate": 'Bearer realm="kaption-api"' },
  });
  const parsed = parseToken(token);
  if (!parsed) return invalid;
  const accountRef = await env.OAUTH_KV.get(keyIndex(parsed.id));
  if (!accountRef) return invalid;
  if (!(await apiModeOnForAccount(env, accountRef))) {
    return problem({ status: 403, code: "api_mode_off", detail: "API mode is not available for this account.", headers: NO_STORE });
  }
  return { accountRef, keyId: parsed.id, secret: parsed.secret };
}

function refusal(answer: { status: number; code: string; detail: string; retryAfter?: number }): Response {
  return problem({
    status: answer.status,
    code: answer.code,
    detail: answer.detail,
    headers: { ...NO_STORE, ...(answer.retryAfter ? { "Retry-After": String(answer.retryAfter) } : {}) },
  });
}

export function registerApiModeRoutes(app: Hono<{ Bindings: Env }>, deps: Partial<ApiCallDeps> = {}): void {
  const execute = deps.execute ?? executeApiTool;
  const now = deps.now ?? Date.now;

  for (const path of ["/ext/api-keys", "/ext/api-keys/audit", "/ext/api-keys/:id"]) {
    app.options(path, () => new Response(null, { status: 204, headers: MANAGE_CORS }));
  }

  // api-mode.KEYS.1-7 — create.
  app.post("/ext/api-keys", async (c) => {
    const account = await managingAccount(c.req.header("Authorization"), c.env);
    if (account === "unauthorized") return unauthorized(MANAGE_CORS);
    if (!account) return notFound(MANAGE_CORS);
    let body: CreateInput;
    try {
      body = (await c.req.json()) as CreateInput;
    } catch {
      return problem({ status: 400, code: "invalid_json", detail: "Send the key's settings as a JSON object.", headers: MANAGE_CORS });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return problem({ status: 400, code: "invalid_json", detail: "Send the key's settings as a JSON object.", headers: MANAGE_CORS });
    }
    const answer = await keysFor(c.env, account).create(body);
    if (!answer.ok) return problem({ status: answer.status, code: answer.code, detail: answer.detail, headers: MANAGE_CORS });
    // api-mode.STORE.2 — the key id finds its account; KV forgets it once a temporary key has expired.
    const ttl = answer.key.expiresAt === null ? undefined : Math.max(60, Math.ceil((answer.key.expiresAt - now()) / 1000));
    await c.env.OAUTH_KV.put(keyIndex(answer.key.id), account, ttl ? { expirationTtl: ttl } : {});
    // api-mode.KEYS.4 — shown once, never cached.
    return c.json(
      { key: answer.key, secret: answer.secret, note: "Copy this key now: Kaption keeps only a fingerprint of it and cannot show it again." },
      201,
      { ...MANAGE_CORS, ...NO_STORE },
    );
  });

  // api-mode.LIST.1-2
  app.get("/ext/api-keys", async (c) => {
    const account = await managingAccount(c.req.header("Authorization"), c.env);
    if (account === "unauthorized") return unauthorized(MANAGE_CORS);
    if (!account) return notFound(MANAGE_CORS);
    return c.json({ keys: await keysFor(c.env, account).list() }, 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.AUDIT.3
  app.get("/ext/api-keys/audit", async (c) => {
    const account = await managingAccount(c.req.header("Authorization"), c.env);
    if (account === "unauthorized") return unauthorized(MANAGE_CORS);
    if (!account) return notFound(MANAGE_CORS);
    const keyId = c.req.query("key") || undefined;
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit")) || 200));
    return c.json({ calls: await keysFor(c.env, account).auditLog(keyId, limit) }, 200, { ...MANAGE_CORS, ...NO_STORE });
  });

  // api-mode.REVOKE.1-3
  app.delete("/ext/api-keys/:id", async (c) => {
    const account = await managingAccount(c.req.header("Authorization"), c.env);
    if (account === "unauthorized") return unauthorized(MANAGE_CORS);
    if (!account) return notFound(MANAGE_CORS);
    const id = c.req.param("id");
    if (!/^[A-Za-z0-9]{16}$/.test(id)) return problem({ status: 400, code: "invalid_key_id", detail: "Invalid key id.", headers: MANAGE_CORS });
    const revoked = await keysFor(c.env, account).revoke(id);
    if (!revoked) return notFound(MANAGE_CORS);
    // REVOKE.2 — the object already refuses it; the index goes too (only if it is this account's).
    if ((await c.env.OAUTH_KV.get(keyIndex(id))) === account) await c.env.OAUTH_KV.delete(keyIndex(id));
    return c.json({ ok: true }, 200, MANAGE_CORS);
  });

  // api-mode.CALL.5 — the tools this key may call.
  app.get("/api/v1/tools", async (c) => {
    const caller = await callingAccount(c.req.raw, c.env);
    if (caller instanceof Response) return caller;
    const keys = keysFor(c.env, caller.accountRef);
    const auth = await keys.authorize({ keyId: caller.keyId, secret: caller.secret, ip: clientIp(c.req.raw), tool: "", needs: "read" });
    if (!auth.ok) return refusal(auth);
    const tools = TOOLS.filter((t) => API_TOOLS.has(t.name)).map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      readOnly: t.annotations?.readOnlyHint === true,
    }));
    return c.json({ tools }, 200, NO_STORE);
  });

  // api-mode.CALL.1-9 — call one tool.
  app.post("/api/v1/tools/:name", async (c) => {
    const caller = await callingAccount(c.req.raw, c.env);
    if (caller instanceof Response) return caller;
    const tool = c.req.param("name");
    const ip = clientIp(c.req.raw);
    const keys = keysFor(c.env, caller.accountRef);
    // CALL.6 — only the tools API mode serves; checked after the key so the list is not probed anonymously.
    if (!API_TOOLS.has(tool)) {
      const auth = await keys.authorize({ keyId: caller.keyId, secret: caller.secret, ip, tool: "", needs: "read" });
      if (!auth.ok) return refusal(auth);
      return problem({ status: 404, code: "unknown_tool", detail: `API mode does not serve ${tool.slice(0, 64)}. GET /api/v1/tools lists what it serves.`, headers: NO_STORE });
    }
    const auth = await keys.authorize({ keyId: caller.keyId, secret: caller.secret, ip, tool, needs: scopeFor(tool, isReadOnlyTool) });
    if (!auth.ok) return refusal(auth);
    const raw = await c.req.text();
    if (raw.length > API_MAX_BODY_BYTES) {
      await keys.finish({ at: now(), keyId: caller.keyId, tool, outcome: "invalid_request", ip, ms: 0 });
      return problem({ status: 413, code: "body_too_large", detail: "The arguments are too large.", headers: NO_STORE });
    }
    let args: unknown = {};
    if (raw.trim()) {
      try {
        args = JSON.parse(raw);
      } catch {
        args = null;
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      await keys.finish({ at: now(), keyId: caller.keyId, tool, outcome: "invalid_request", ip, ms: 0 });
      return problem({ status: 400, code: "invalid_json", detail: "Send the tool's arguments as a JSON object.", headers: NO_STORE });
    }
    const started = now();
    const answer = await execute(c.env, caller.accountRef, caller.keyId, tool, args as Record<string, unknown>);
    // api-mode.AUDIT.1 — who, what, from where, how it went, how long: never the arguments or the answer.
    await keys.finish({ at: started, keyId: caller.keyId, tool, outcome: answer.outcome, ip, ms: Math.max(0, now() - started) });
    return c.json(answer.body, answer.status as 200, NO_STORE);
  });
}
