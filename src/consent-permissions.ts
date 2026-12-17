/**
 * mcp-connection-permissions.RELAY.2-3, RELAY.8 — what the consent page needs about the account (its plan, trial and
 * WhatsApp Lists) and what it stores with the grant.
 */
import type { Env } from "./types";
import { consentMetadata, listsOf, tierIsBusiness } from "./connection-permissions";
import { aliasedRoom, relayWithAliasSettled } from "./phone-alias";

export interface ConsentPlan {
  /** Business or its trial; false: Free/Pro/Lifetime; null: unknown (rest-api didn't answer). */
  business: boolean | null;
  /** RELAY.8 — when the Business trial ends (ms), when rest-api says so. */
  trialUntil: number | null;
  /** RELAY.3 — the account already used its trial (the offer becomes "See Business plans"). */
  trialUsed: boolean;
}

export type ConsentVariant = "business" | "trial" | "free" | "unknown";

const UNKNOWN: ConsentPlan = { business: null, trialUntil: null, trialUsed: false };

function epochOf(value: unknown): number | null {
  const t = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
  return Number.isFinite(t) && t > Date.UTC(2020, 0, 1) && t < Date.UTC(2100, 0, 1) ? t : null;
}

/** RELAY.2-3, RELAY.8 — rest-api's plan answer (POST /__internal/mcp-ledger/plan) read for the consent page. */
export function consentPlanOf(answer: unknown): ConsentPlan {
  if (!answer || typeof answer !== "object") return UNKNOWN;
  const v = answer as Record<string, unknown>;
  const business = tierIsBusiness(typeof v.tier === "string" ? v.tier : null);
  if (business === null) return UNKNOWN;
  const trialUntil = business ? epochOf(v.trial_until ?? v.trialUntil) : null;
  return { business, trialUntil, trialUsed: v.trial_used === true || v.trialUsed === true };
}

/** The account's plan for the consent page; unknown on any failure. */
export async function consentPlan(
  env: Pick<Env, "INTERNAL_API_BASE_URL" | "INTERNAL_API_KEY">,
  phone: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ConsentPlan> {
  if (!env.INTERNAL_API_BASE_URL || !env.INTERNAL_API_KEY || !phone) return UNKNOWN;
  try {
    const res = await fetchImpl(`${env.INTERNAL_API_BASE_URL.replace(/\/$/, "")}/__internal/mcp-ledger/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": env.INTERNAL_API_KEY },
      body: JSON.stringify({ phone }),
      signal: AbortSignal.timeout(4_000),
    });
    if (res.status !== 200) return UNKNOWN;
    return consentPlanOf(await res.json().catch(() => null));
  } catch {
    return UNKNOWN;
  }
}

/** RELAY.2, RELAY.3, RELAY.8 — which consent page this plan sees. */
export function consentVariant(plan: ConsentPlan, now = Date.now()): ConsentVariant {
  if (plan.business === null) return "unknown";
  if (!plan.business) return "free";
  return plan.trialUntil !== null && plan.trialUntil > now ? "trial" : "business";
}

/** RELAY.8 — whole days left in the trial (at least 1 while it runs), or null. */
export function trialDaysLeft(plan: ConsentPlan, now = Date.now()): number | null {
  if (plan.trialUntil === null || plan.trialUntil <= now) return null;
  return Math.max(1, Math.ceil((plan.trialUntil - now) / 86_400_000));
}

/** What the account's extension said about per-assistant permissions. */
export interface PermissionFeatures {
  /** FLAG.1 — features.connection_permissions true (MCP_CONNECTION_PERMISSIONS on). */
  on: boolean;
  /** V2.4 — features.permissions_v2 true too (MCP_PERMISSIONS_V2 on): masking off by default. */
  v2: boolean;
}

/**
 * mcp-connection-permissions.FLAG.1, RELAY.7, V2.4 — the features the account's extension reported when it signed in
 * (or last changed them), read from its relay room like every other per-account feature. Both false when no extension
 * is connected or an older one said nothing; v2 only counts with the feature on.
 */
export async function permissionFeaturesFor(env: Pick<Env, "RELAY_ROOM" | "OAUTH_KV">, accountRef: string): Promise<PermissionFeatures> {
  try {
    type Features = { connection_permissions?: boolean; permissions_v2?: boolean };
    const room = (ref: string) => env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(ref)) as unknown as { manageFeatures(): Promise<Features | null> };
    let features = await room(accountRef).manageFeatures();
    if (!features) {
      const alias = await aliasedRoom(env.OAUTH_KV, accountRef).catch(() => null);
      if (alias) features = await room(alias).manageFeatures();
    }
    const on = features?.connection_permissions === true;
    return { on, v2: on && features?.permissions_v2 === true };
  } catch {
    return { on: false, v2: false };
  }
}

/**
 * mcp-connection-permissions.FLAG.1, RELAY.7 — the account's extension said features.connection_permissions true
 * (MCP_CONNECTION_PERMISSIONS on). False when no extension is connected or an older one said nothing.
 */
export async function permissionsOnFor(env: Pick<Env, "RELAY_ROOM" | "OAUTH_KV">, accountRef: string): Promise<boolean> {
  return (await permissionFeaturesFor(env, accountRef)).on;
}

/**
 * RELAY.2-3 — the grant metadata for the posted choice, decided by the account's plan; nothing when the plan is unknown
 * or the account's extension doesn't have the feature on (the connection keeps today's access). V2.4-2 — with v2, a
 * choice posted without masking stores masking off.
 */
export async function consentMetadataFor(
  env: Pick<Env, "INTERNAL_API_BASE_URL" | "INTERNAL_API_KEY" | "RELAY_ROOM" | "OAUTH_KV">,
  phone: string,
  accountRef: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const v = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (v.permissions === undefined && v.hideLists === undefined) return {};
  const features = await permissionFeaturesFor(env, accountRef);
  if (!features.on) return {};
  const plan = await consentPlan(env, phone, fetchImpl);
  return consentMetadata(plan.business, body, features.v2);
}

/**
 * RELAY.2-3 — the account's WhatsApp Lists, asked from its extension (manage_lists list) when it is connected; [] when
 * it isn't or doesn't answer within 4 s. Sent as already decided by the ledger (metered), so it is never charged.
 */
export async function consentLists(env: Pick<Env, "RELAY_ROOM" | "OAUTH_KV">, accountRef: string): Promise<Array<{ id: string; name: string }>> {
  try {
    const answer = await Promise.race([
      relayWithAliasSettled(env, accountRef, "manage_lists", { action: "list" }, { metered: true }),
      new Promise((resolve) => setTimeout(() => resolve(null), 4_000)),
    ]);
    return listsOf(answer);
  } catch {
    return [];
  }
}
