/**
 * mcp-connect-flow.SETUP_ID, SETUP_CLAIM — the relay's setup-ID endpoints outside OAuth (Hono, like /ext/connect-code):
 *
 *   GET  /setup/claude        SETUP_ID.1  302 → claude.ai's Add custom connector with …/mcp?setup=<new ID>
 *   GET  /setup/chatgpt       mcp-chatgpt-plugin.COLD.3  302 → Kaption's plugin in ChatGPT
 *   POST /setup               SETUP_ID.2  {id, connectorUrl, claudeUrl, expiresAt}; CORS for kaptionai.com
 *   POST /ext/setup/lookup    SETUP_CLAIM.1  Kaption JWT + {attempt | code} → {app, taken, approved}
 *   POST /ext/setup/claim     SETUP_CLAIM.2-5  Kaption JWT + {attempt | code, connectCode, via} → {app, masked}
 *
 * Plus the two hooks inside the OAuth router: the setup ID read from /authorize's `resource` (SETUP_SIGNIN.1) and the
 * owner check on /mcp?setup= (SETUP_CLAIM.8).
 */
import type { Hono } from "hono";
import type { Env } from "./types";
import { CHATGPT_SETUP_PREVIEW_COOKIE, CHATGPT_SETUP_PREVIEW_MAX_AGE } from "./chatgpt-plugin";
import { CHATGPT_PLUGIN_URL } from "./connect-flow-v2";
import { connectDeps, redeemConnectCode } from "./connect-code";
import { deriveAccountRef, validateJwt } from "./otp";
import { accountRefsForPhone } from "./phone-alias";
import { problem } from "./problem";
import { rateLimitHeaders, tooManyRequests, type LimitStatus } from "./rate-limit";
import { ga4Enabled } from "./ga4";
import {
  attemptFacts,
  claimAttempt,
  countWrong,
  lookupAttempt,
  reportSetup,
  mintSetupId,
  readSetupId,
  setupClaudeUrl,
  setupConnectorUrl,
  setupOwner,
  setupExtrasFrom,
  setupParamFrom,
  takeMint,
  wrongLimit,
  type ClaimVia,
  type SetupDeps,
  type SetupExtras,
  type SetupFacts,
  type SetupReporter,
} from "./setup-id";

/** SETUP_KPI.4 — the GA4 reporter for a Hono request (its waitUntil when there is one). */
type WithCtx = { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } };
function reporterFor(c: WithCtx): SetupReporter {
  let waitUntil: SetupReporter["waitUntil"] = null;
  try {
    // Hono's getter throws when the request came without an execution context.
    const ctx = c.executionCtx;
    waitUntil = (p) => ctx.waitUntil(p);
  } catch {
    waitUntil = null;
  }
  return { env: c.env, waitUntil };
}

export function setupDeps(env: Pick<Env, "OAUTH_KV" | "EPHEMERAL_STATE_SECRET">): SetupDeps {
  return { kv: env.OAUTH_KV, secret: env.EPHEMERAL_STATE_SECRET };
}

/** SETUP_ID.2 — the website's origins. */
export const SETUP_WEBSITE_ORIGINS = new Set(["https://kaptionai.com", "https://www.kaptionai.com"]);

function websiteCors(origin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && SETUP_WEBSITE_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

/** The extension's service worker calls these with its Kaption JWT (as /ext/connect-code). */
const APP_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

/** Two phones are one account: the same number, or one Brazilian mobile line written both ways (CLOUD_RELAY.17). */
export function sameAccountFor(secret: string) {
  return async (a: string, b: string): Promise<boolean> => {
    const refs = await accountRefsForPhone(a, secret);
    const other = await deriveAccountRef(b, secret);
    return !!other && refs.includes(other);
  };
}

function parseVia(value: unknown): ClaimVia {
  return value === "desktop" || value === "extension" ? value : "code";
}

export function registerSetupRoutes(app: Hono<{ Bindings: Env }>, origin: (url: URL) => string): void {
  type Minted =
    | { limited: LimitStatus }
    | { limited?: undefined; info: Awaited<ReturnType<typeof mintSetupId>>; status: LimitStatus; base: string; extras: SetupExtras };
  async function mint(c: WithCtx & { req: { header: (n: string) => string | undefined; url: string } }, via: "redirect" | "api", given: SetupExtras = {}): Promise<Minted> {
    const ip = c.req.header("cf-connecting-ip") || "unknown";
    const limit = await takeMint(c.env.OAUTH_KV, ip);
    if (!limit.allowed) return { limited: limit.status };
    const url = new URL(c.req.url);
    const info = await mintSetupId(c.env.EPHEMERAL_STATE_SECRET, { preview: url.searchParams.get("preview") === "1" });
    // SETUP_ID.7-8 — the website's page language and install click id (query on the link; body or query on the API).
    const extras: SetupExtras = { lang: given.lang ?? url.searchParams.get("lang"), ref: given.ref ?? url.searchParams.get("ref") };
    // SETUP_KPI.1, 4 — both endpoints lead to claude.ai's Add custom connector.
    reportSetup(reporterFor(c), "created", via, { setupId: info.id, ref: extras.ref, lang: extras.lang, app: "Claude" });
    return { info, status: limit.status, base: origin(url), extras };
  }

  // SETUP_ID.1 — a plain link on the website: no script, no popup blocker, no CORS.
  app.get("/setup/claude", async (c) => {
    const made = await mint(c, "redirect");
    if (made.limited) {
      return tooManyRequests(made.limited, "Too many setup links from this network. Try again in a few minutes.");
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: setupClaudeUrl(made.base, made.info.id, made.extras),
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
        ...rateLimitHeaders(made.status),
      },
    });
  });

  // mcp-chatgpt-plugin.COLD.3 — to Kaption's plugin in ChatGPT; ?preview=1 lets this browser see the setup sign-in first.
  app.get("/setup/chatgpt", (c) => {
    const headers = new Headers({ Location: CHATGPT_PLUGIN_URL, "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
    if (new URL(c.req.url).searchParams.get("preview") === "1") {
      headers.append("Set-Cookie", `${CHATGPT_SETUP_PREVIEW_COOKIE}=1; Path=/authorize; Max-Age=${CHATGPT_SETUP_PREVIEW_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`);
    }
    return new Response(null, { status: 302, headers });
  });

  app.options("/setup", (c) => new Response(null, { status: 204, headers: websiteCors(c.req.header("Origin")) }));
  // SETUP_ID.2 — for a website that builds the claude.ai link itself.
  app.post("/setup", async (c) => {
    const cors = websiteCors(c.req.header("Origin"));
    let given: SetupExtras = {};
    try {
      const parsed = (await c.req.raw.clone().json()) as { lang?: unknown; ref?: unknown } | null;
      if (parsed && typeof parsed === "object") {
        given = { lang: typeof parsed.lang === "string" ? parsed.lang : undefined, ref: typeof parsed.ref === "string" ? parsed.ref : undefined };
      }
    } catch {
      // No body, or not JSON: the query (if any) decides.
    }
    const made = await mint(c, "api", given);
    if (made.limited) {
      return tooManyRequests(made.limited, "Too many setup links from this network. Try again in a few minutes.", { headers: cors });
    }
    return c.json(
      {
        id: made.info.id,
        connectorUrl: setupConnectorUrl(made.base, made.info.id, made.extras),
        claudeUrl: setupClaudeUrl(made.base, made.info.id, made.extras),
        expiresAt: made.info.expiresAt,
      },
      200,
      { ...cors, "Cache-Control": "no-store", ...rateLimitHeaders(made.status) },
    );
  });

  app.options("/ext/setup/lookup", () => new Response(null, { status: 204, headers: APP_CORS }));
  app.options("/ext/setup/claim", () => new Response(null, { status: 204, headers: APP_CORS }));

  async function caller(env: Env, authorization: string | undefined): Promise<{ phone: string; accountRef: string } | null> {
    const phone = authorization?.startsWith("Bearer ") ? await validateJwt(env.JWT_SECRET, authorization.slice(7)) : null;
    if (!phone) return null;
    const accountRef = await deriveAccountRef(phone, env.PHONE_REF_SECRET);
    return accountRef ? { phone, accountRef } : null;
  }

  function unauthorized(): Response {
    return problem({ status: 401, code: "invalid_token", detail: "Send Kaption's JWT as a Bearer token.", headers: APP_CORS, extra: { error: "invalid_token" } });
  }

  async function body(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
    try {
      const parsed = await c.req.json();
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  // SETUP_CLAIM.1 — the prompt's facts; nothing changes.
  app.post("/ext/setup/lookup", async (c) => {
    const who = await caller(c.env, c.req.header("Authorization"));
    if (!who) return unauthorized();
    const limit = await wrongLimit(c.env.OAUTH_KV, who.accountRef);
    if (limit.remaining <= 0) return tooManyRequests(limit, "Too many setup codes tried. Wait a few minutes.", { headers: APP_CORS });
    const input = await body(c);
    const result = await lookupAttempt(setupDeps(c.env), { attempt: input.attempt, code: input.code }, who.phone, sameAccountFor(c.env.PHONE_REF_SECRET));
    if (!result.ok) {
      await countWrong(c.env.OAUTH_KV, who.accountRef);
      return c.json({ ok: false, error: result.reason }, 404, APP_CORS);
    }
    return c.json(result, 200, APP_CORS);
  });

  // SETUP_CLAIM.2-5 — approve one attempt with a proven phone.
  app.post("/ext/setup/claim", async (c) => {
    const who = await caller(c.env, c.req.header("Authorization"));
    if (!who) return unauthorized();
    const limit = await wrongLimit(c.env.OAUTH_KV, who.accountRef);
    if (limit.remaining <= 0) return tooManyRequests(limit, "Too many setup codes tried. Wait a few minutes.", { headers: APP_CORS });
    const input = await body(c);
    const via = parseVia(input.via);
    const reporter = reporterFor(c);
    // SETUP_KPI.5 — the attempt's click id, language and app for the GA4 events (read only when GA4 is on).
    const facts: SetupFacts = ga4Enabled(c.env)
      ? (await attemptFacts(setupDeps(c.env), { attempt: input.attempt, code: input.code }).catch(() => null)) ?? {}
      : {};
    reportSetup(reporter, "claim_requested", via, facts);
    const refuse = async (status: number, error: string) => {
      reportSetup(reporter, "claim_refused", error, facts, via);
      return c.json({ ok: false, error }, status as 400, APP_CORS);
    };
    // SETUP_CLAIM.2 — the proof: a connect code minted after the WhatsApp handshake, for the JWT's own phone.
    const proven = await redeemConnectCode(connectDeps(c.env), input.connectCode);
    if (!proven) return refuse(400, "connect_code_expired");
    const same = sameAccountFor(c.env.PHONE_REF_SECRET);
    if (!(await same(who.phone, proven))) return refuse(403, "phone_mismatch");
    const result = await claimAttempt(setupDeps(c.env), { attempt: input.attempt, code: input.code }, proven, via, same);
    if (!result.ok) {
      if (result.reason === "setup_expired") await countWrong(c.env.OAUTH_KV, who.accountRef);
      return refuse(result.reason === "setup_taken" ? 409 : result.reason === "phone_mismatch" ? 403 : 400, result.reason);
    }
    reportSetup(reporter, "claimed", via, facts);
    return c.json(result, 200, APP_CORS);
  });
}

/** Paths these routes answer (the OAuth router sends them to the outer app). */
export function isSetupRoute(pathname: string): boolean {
  return pathname === "/setup" || pathname === "/setup/claude" || pathname === "/setup/chatgpt" || pathname === "/ext/setup/lookup" || pathname === "/ext/setup/claim";
}

/**
 * SETUP_SIGNIN.1 — the setup ID the app named in /authorize's `resource` (the address it was given), when the relay
 * signed it. Read before `resource` is made canonical (which drops the query).
 */
export async function setupFromAuthorize(url: URL, secret: string): Promise<string | null> {
  return (await setupAuthorizeInfo(url, secret))?.id ?? null;
}

/** SETUP_SIGNIN.1, SETUP_ID.7-8 — the signed setup ID in `resource`, with the language and click id its address carries. */
export async function setupAuthorizeInfo(
  url: URL,
  secret: string,
): Promise<{ id: string; lang: string | null; ref: string | null } | null> {
  for (const value of url.searchParams.getAll("resource")) {
    const raw = setupParamFrom(value);
    const info = raw ? await readSetupId(secret, raw) : null;
    if (info) return { id: info.id, ...setupExtrasFrom(value) };
  }
  return null;
}

/**
 * SETUP_CLAIM.8 — a token used on a claimed /mcp?setup= address must be that phone's. Null: nothing to refuse (no setup
 * param, an unclaimed or unknown ID, no token yet — the library answers those).
 */
export async function refuseForeignSetupToken(request: Request, env: Env, accountRef: string | null): Promise<Response | null> {
  const url = new URL(request.url);
  const raw = url.searchParams.get("setup");
  if (!raw || !accountRef) return null;
  const owner = await setupOwner(setupDeps(env), raw);
  if (!owner) return null;
  const refs = await accountRefsForPhone(owner, env.PHONE_REF_SECRET);
  if (refs.includes(accountRef)) return null;
  return problem({
    status: 403,
    code: "setup_other_number",
    detail: "This Kaption address belongs to another WhatsApp number. Remove the connector and add Kaption again.",
  });
}
