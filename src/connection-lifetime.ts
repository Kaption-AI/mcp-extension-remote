/**
 * How long an AI app (Claude, ChatGPT, …) stays connected — mcp.CLOUD_RELAY.9–12.
 *
 * The person picks it on the consent page: until 90 days pass without use
 * (the default), for one year, or until they disconnect it. The OAuth library
 * can only give a connection a FIXED refresh-token lifetime, set when the
 * connection is created, so it enforces the one-year choice by itself. The
 * other two are open-ended in the library; for "90 days without use" the relay
 * records every successful token exchange and refuses — and revokes — a
 * refresh that arrives after 90 idle days.
 *
 * Before this, every connection got the library defaults: a refresh token that
 * died 30 days after the person connected, however much they used it, and a
 * client registration that died at 90 days. Connections from that era carry
 * no `lifetime`; they move to the default on their next refresh, or through
 * scripts/migrate-connection-lifetimes.mjs.
 */
import type {
  OAuthHelpers,
  TokenExchangeCallbackOptions,
  TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import {
  DEFAULT_CONNECTION_LIFETIME,
  FIXED_LIFETIME_DAYS,
  IDLE_LIMIT_DAYS,
  parseConnectionLifetime,
  type ConnectionLifetime,
} from "./connection-lifetime-options";
import { KNOWN_CLIENT_HOSTS } from "./redirect-policy";
import { connectionSourceFrom, type ConnectionSource } from "./connection-source";
import { audit, refreshBlocked } from "./another-app";
import { logRefreshFailure, type RefreshFailure } from "./refresh-failures";

const DAY_SECONDS = 24 * 3600;

export const IDLE_LIMIT_SECONDS = IDLE_LIMIT_DAYS * DAY_SECONDS;

export const FIXED_LIFETIME_SECONDS = FIXED_LIFETIME_DAYS * DAY_SECONDS;

// Activity records outlive the idle limit, then clean themselves up.
const ACTIVITY_RETENTION_SECONDS = IDLE_LIMIT_SECONDS + 30 * DAY_SECONDS;

export const IDLE_EXPIRED_DESCRIPTION =
  "This connection ended after 90 days without use. Connect Kaption again to continue.";

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * OAuthProvider `tokenExchangeCallback`: gives a one-year connection its
 * library lifetime at the first token exchange. The library rejects
 * `refreshTokenTTL` during a refresh, so only the authorization-code grant is
 * answered; every other connection keeps the provider's open-ended default.
 */
export function connectionLifetimeCallback(
  options: TokenExchangeCallbackOptions,
): TokenExchangeCallbackResult | undefined {
  if ((options.grantType as string) !== "authorization_code") return undefined;
  if (parseConnectionLifetime(options.props?.connectionLifetime) !== "fixed-1y") return undefined;
  return { refreshTokenTTL: FIXED_LIFETIME_SECONDS };
}

export interface GrantRef {
  userId: string;
  grantId: string;
}

/** The `userId:grantId` a library token starts with, or null when it isn't one. */
export function grantRefFromToken(token: unknown): GrantRef | null {
  if (typeof token !== "string") return null;
  const parts = token.split(":");
  if (parts.length !== 3 || parts.some((part) => !part)) return null;
  return { userId: parts[0], grantId: parts[1] };
}

export const grantKey = (ref: GrantRef) => `grant:${ref.userId}:${ref.grantId}`;

/** When the connection last completed a token exchange (epoch seconds). */
export const activityKey = (ref: GrantRef) => `conn-activity:${ref.userId}:${ref.grantId}`;

/** The parts of the library's stored grant this module reads or rewrites. */
export interface StoredGrant {
  clientId: string;
  createdAt: number;
  expiresAt?: number;
  refreshTokenId?: string;
  refreshTokenWrappedKey?: string;
  previousRefreshTokenId?: string;
  previousRefreshTokenWrappedKey?: string;
  metadata?: { lifetime?: string; lifetimeSince?: number; [key: string]: unknown } | null;
  [key: string]: unknown;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The library's own test: the token hashes to the grant's current or previous refresh-token id. */
async function isGrantRefreshToken(grant: StoredGrant, token: string): Promise<boolean> {
  const id = await sha256Hex(token);
  return id === grant.refreshTokenId || id === grant.previousRefreshTokenId;
}

export async function recordActivity(kv: KVNamespace, ref: GrantRef, at = nowSeconds()): Promise<void> {
  await kv.put(activityKey(ref), String(at), { expirationTtl: ACTIVITY_RETENTION_SECONDS });
}

/** When the idle clock started: the last use, or when the connection or its lifetime began. */
function idleSince(grant: Pick<StoredGrant, "createdAt" | "metadata">, lastUsed: number): number {
  return Math.max(lastUsed, Number(grant.metadata?.lifetimeSince) || 0, Number(grant.createdAt) || 0);
}

/** Rewrites a client registration without its KV expiration, if it has one. */
export async function dropClientExpiry(kv: KVNamespace, clientId: string): Promise<void> {
  if (!clientId) return;
  const name = `client:${clientId}`;
  const listed = await kv.list({ prefix: name, limit: 10 });
  if (!listed.keys.find((key) => key.name === name)?.expiration) return;
  const value = await kv.get(name);
  if (value !== null) await kv.put(name, value);
}

/**
 * mcp.CLOUD_RELAY.11 — a connection from before lifetimes, moved to the
 * default: its 30-day deadline dropped, its idle clock started at `at`.
 */
export function withDefaultLifetime(grant: StoredGrant, at: number): StoredGrant {
  const updated: StoredGrant = {
    ...grant,
    metadata: { ...(grant.metadata ?? {}), lifetime: DEFAULT_CONNECTION_LIFETIME, lifetimeSince: at },
  };
  delete updated.expiresAt;
  return updated;
}

/**
 * Moves a pre-lifetime connection to the default. Runs before the library
 * handles the refresh, so the library reads — and keeps — the updated record.
 */
export async function adoptDefaultLifetime(
  kv: KVNamespace,
  ref: GrantRef,
  grant: StoredGrant,
  at = nowSeconds(),
): Promise<void> {
  // No expiration: the connection is open-ended in the library from now on.
  await kv.put(grantKey(ref), JSON.stringify(withDefaultLifetime(grant, at)));
  await dropClientExpiry(kv, grant.clientId);
}

export type RefreshVerdict = "allow" | "idle-expired" | "another-app-off";

export const ANOTHER_APP_OFF_DESCRIPTION =
  "Kaption has turned off connections from this app for now. Try again later.";

/**
 * Decides a refresh before the library runs it. Only a caller holding the
 * connection's valid refresh token changes anything; anything else is left for
 * the library to reject.
 */
export async function checkRefresh(
  kv: KVNamespace,
  refreshToken: string,
  at = nowSeconds(),
): Promise<RefreshVerdict> {
  const ref = grantRefFromToken(refreshToken);
  if (!ref) return "allow";
  const grant = await kv.get<StoredGrant>(grantKey(ref), "json");
  if (!grant || !(await isGrantRefreshToken(grant, refreshToken))) return "allow";
  // mcp.ANOTHER_APP.9 — the owner's kill switch (or the deny list) holds an unknown website's connection, unrevoked.
  if (await refreshBlocked(kv, grant.metadata)) return "another-app-off";
  // mcp.ANOTHER_APP.8 — an unknown website's connection always ends after 90 days without use, whatever it says.
  const anotherApp = grant.metadata?.anotherApp === true;
  if (!grant.metadata?.lifetime && !anotherApp) {
    await adoptDefaultLifetime(kv, ref, grant, at);
    return "allow";
  }
  if (!anotherApp && parseConnectionLifetime(grant.metadata?.lifetime) !== "inactive-90d") return "allow";
  const since = idleSince(grant, Number(await kv.get(activityKey(ref))) || 0);
  return since > 0 && at - since > IDLE_LIMIT_SECONDS ? "idle-expired" : "allow";
}

/**
 * mcp.CLOUD_RELAY.22 — Google's apps (Gemini custom connectors, Google Connected Apps) expect the refresh token they
 * hold to stay the same: "do not rotate refresh tokens". A client counts as Google's when it registered only Google's
 * OAuth redirect hosts (redirect-policy.ts). Everyone else keeps rotation.
 */
export function isGoogleClient(client: { redirectUris?: unknown } | null | undefined): boolean {
  const uris = Array.isArray(client?.redirectUris) ? client.redirectUris : [];
  if (uris.length === 0) return false;
  return uris.every((uri) => {
    try {
      const url = new URL(String(uri));
      return url.protocol === "https:" && (KNOWN_CLIENT_HOSTS as readonly string[]).includes(url.hostname.toLowerCase());
    } catch {
      return false;
    }
  });
}

/**
 * mcp.CLOUD_RELAY.22 — after the library answered a refresh for a Google client, the grant goes back to the refresh
 * token the client sent (the library always mints a new one and keeps the sent one only as "previous"), and the answer
 * carries that same token. The connection's lifetime still runs as the person chose: "While I use it" restarts its
 * 90-day clock on every refresh (recordActivity), which is the expiry extension Google asks for. Anything unexpected
 * leaves the library's rotated answer as it was, which stays valid.
 */
export async function keepGoogleRefreshToken(
  kv: KVNamespace,
  ref: GrantRef,
  refreshToken: string,
  response: Response,
  at = nowSeconds(),
): Promise<Response> {
  const grant = await kv.get<StoredGrant>(grantKey(ref), "json");
  if (!grant) return response;
  const client = await kv.get<{ redirectUris?: unknown }>(`client:${grant.clientId}`, "json");
  if (!isGoogleClient(client)) return response;
  if (grant.previousRefreshTokenId !== (await sha256Hex(refreshToken)) || !grant.previousRefreshTokenWrappedKey) {
    return response;
  }
  const body = (await response.clone().json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.refresh_token !== "string") return response;

  const restored: StoredGrant = {
    ...grant,
    refreshTokenId: grant.previousRefreshTokenId,
    refreshTokenWrappedKey: grant.previousRefreshTokenWrappedKey,
  };
  delete restored.previousRefreshTokenId;
  delete restored.previousRefreshTokenWrappedKey;
  // Same KV expiration rule as the library (never below its 60 s floor plus margin).
  const options = restored.expiresAt !== undefined ? { expiration: Math.max(restored.expiresAt, at + 120) } : {};
  await kv.put(grantKey(ref), JSON.stringify(restored), options);

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...body, refresh_token: refreshToken }), { status: response.status, headers });
}

function invalidGrant(description: string): Response {
  return Response.json(
    { error: "invalid_grant", error_description: description },
    { status: 400, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } },
  );
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  if (!(request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) return null;
  try {
    return new URLSearchParams(await request.clone().text());
  } catch {
    return null;
  }
}

/**
 * Wraps the library's `POST /token`. A refresh on a connection idle past its
 * limit is refused and the connection revoked; every successful exchange
 * restarts the idle clock. This bookkeeping never fails a token request on
 * its own — the library still decides everything else.
 */
export async function handleTokenRequest(
  request: Request,
  env: { OAUTH_KV: KVNamespace },
  ctx: ExecutionContext,
  forward: (request: Request) => Promise<Response>,
  helpers: () => OAuthHelpers,
): Promise<Response> {
  const form = await readForm(request);
  const grantType = form?.get("grant_type");

  if (grantType === "refresh_token") {
    const refreshToken = form?.get("refresh_token") ?? "";
    const ref = grantRefFromToken(refreshToken);
    // refresh-failures.LOG.1, .3
    const logFailure = (failure: RefreshFailure) =>
      ctx.waitUntil(logRefreshFailure(env.OAUTH_KV, { clientId: form?.get("client_id"), userId: ref?.userId, ...failure }));
    let verdict: RefreshVerdict = "allow";
    try {
      verdict = await checkRefresh(env.OAUTH_KV, refreshToken);
    } catch (error) {
      console.error("[lifetime] refresh check failed:", error instanceof Error ? error.message : error);
    }
    if (verdict === "idle-expired" && ref) {
      try {
        await helpers().revokeGrant(ref.grantId, ref.userId);
        await env.OAUTH_KV.delete(activityKey(ref));
      } catch (error) {
        console.error("[lifetime] revoking an idle connection failed:", error instanceof Error ? error.message : error);
      }
      logFailure({ status: 400, reason: "idle-expired" });
      return invalidGrant(IDLE_EXPIRED_DESCRIPTION);
    }
    if (verdict === "another-app-off") {
      ctx.waitUntil(audit(env.OAUTH_KV, { event: "refresh_refused", accountRef: ref?.userId, reason: "switch_off" }));
      logFailure({ status: 400, reason: "app-switched-off" });
      return invalidGrant(ANOTHER_APP_OFF_DESCRIPTION);
    }
    let response: Response;
    try {
      response = await forward(request);
    } catch (error) {
      logFailure({ status: 500, reason: "exception" });
      throw error;
    }
    if (!response.ok) logFailure({ status: response.status, response: response.clone() });
    if (response.ok && ref) {
      ctx.waitUntil(recordActivity(env.OAUTH_KV, ref).catch(() => undefined));
      try {
        response = await keepGoogleRefreshToken(env.OAUTH_KV, ref, refreshToken, response);
      } catch (error) {
        console.error("[lifetime] keeping a Google refresh token failed:", error instanceof Error ? error.message : error);
      }
    }
    return response;
  }

  if (grantType === "authorization_code") {
    const response = await forward(request);
    if (response.ok) {
      const body = (await response.clone().json().catch(() => null)) as { refresh_token?: unknown } | null;
      const ref = grantRefFromToken(body?.refresh_token);
      if (ref) ctx.waitUntil(recordActivity(env.OAUTH_KV, ref).catch(() => undefined));
    }
    return response;
  }

  return forward(request);
}

/** One AI app connection, as the extension's "Connected apps" list shows it. */
export interface ConnectionView {
  id: string;
  appName: string;
  appUrl: string | null;
  /** Epoch ms. */
  connectedAt: number;
  /** Epoch ms of the last token exchange; null when none is on record. */
  lastUsedAt: number | null;
  lifetime: ConnectionLifetime;
  /** Epoch ms when it disconnects on its own; null means only when disconnected. */
  endsAt: number | null;
  /** mcp-connect-source.RELAY.2 — where the connection was started. */
  source: ConnectionSource;
  /** mcp-custom-apps.LIST.3 — the host, for a website Kaption doesn't know. */
  site?: string;
}

/** The host of an unknown website's connection (mcp.ANOTHER_APP.8), else null. */
export function siteOf(metadata: Record<string, unknown> | null | undefined): string | null {
  return metadata?.anotherApp === true && typeof metadata.destination === "string" ? metadata.destination : null;
}

/** mcp.CLOUD_RELAY.12 — the account's connections, newest first. */
export async function listConnections(
  helpers: OAuthHelpers,
  kv: KVNamespace,
  userId: string,
): Promise<ConnectionView[]> {
  const views: ConnectionView[] = [];
  let cursor: string | undefined;
  do {
    const page = await helpers.listUserGrants(userId, { cursor, limit: 100 });
    for (const grant of page.items) {
      const [client, lastUsedRaw] = await Promise.all([
        helpers.lookupClient(grant.clientId).catch(() => null),
        kv.get(activityKey({ userId, grantId: grant.id })),
      ]);
      const lastUsed = Number(lastUsedRaw) || 0;
      const lifetime = parseConnectionLifetime(grant.metadata?.lifetime);
      // A pre-lifetime connection keeps its old library deadline until it
      // moves to the default; never promise past it.
      const libraryEnd = grant.expiresAt ?? Number.POSITIVE_INFINITY;
      let endsAt = Number.POSITIVE_INFINITY;
      if (lifetime === "fixed-1y") endsAt = libraryEnd;
      if (lifetime === "inactive-90d") {
        endsAt = Math.min(idleSince(grant, lastUsed) + IDLE_LIMIT_SECONDS, libraryEnd);
      }
      views.push({
        id: grant.id,
        // mcp-custom-apps.LIST.3 — an unknown website goes by its real host, never by the name it chose.
        appName: siteOf(grant.metadata) ?? (client?.clientName?.trim() || "AI app"),
        ...(siteOf(grant.metadata) ? { site: siteOf(grant.metadata)! } : {}),
        appUrl: client?.clientUri ?? null,
        connectedAt: grant.createdAt * 1000,
        lastUsedAt: lastUsed ? lastUsed * 1000 : null,
        lifetime,
        endsAt: Number.isFinite(endsAt) ? endsAt * 1000 : null,
        source: connectionSourceFrom(grant.metadata),
      });
    }
    cursor = page.cursor;
  } while (cursor);
  return views.sort((a, b) => b.connectedAt - a.connectedAt);
}

/** mcp.CLOUD_RELAY.12 — revokes one of the account's connections. */
export async function disconnect(
  helpers: OAuthHelpers,
  kv: KVNamespace,
  userId: string,
  grantId: string,
): Promise<void> {
  await helpers.revokeGrant(grantId, userId);
  await kv.delete(activityKey({ userId, grantId }));
}
