/**
 * mcp-connect-flow.SETUP_KPI.4-5 — a small Google Analytics 4 Measurement Protocol sender, so the relay's setup funnel
 * lands in the same GA4 property as the website's events (kaptionai.com, G-48T4DRM70E).
 *
 *   - Off unless the Worker secret GA4_MP_API_SECRET is set (`wrangler secret put GA4_MP_API_SECRET`): without it every
 *     call is a no-op and nothing leaves the relay.
 *   - Fire-and-forget: handed to waitUntil, a short timeout, every error swallowed. It never blocks or fails a request.
 *   - SETUP_KPI.5 (the privacy rule of SETUP_KPI.1): only the allowlisted parameters below go out, each one an enum,
 *     a language code or the website's own click UUID. No phone, setup ID, attempt id, code or IP is ever sent.
 */
import type { Env } from "./types";

export const GA4_MEASUREMENT_ID = "G-48T4DRM70E";
export const GA4_ENDPOINT = "https://www.google-analytics.com/mp/collect";
/** SETUP_KPI.4 — GA4 gets this long; then the send is dropped. */
export const GA4_TIMEOUT_MS = 2500;

export type Ga4Env = Pick<Env, "GA4_MP_API_SECRET">;
export type WaitUntil = ((promise: Promise<unknown>) => void) | null | undefined;

/** SETUP_KPI.5 — the only parameters an event may carry, each with what its value may look like. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PARAM_RULES: Record<string, (value: string) => boolean> = {
  setup_ref: (v) => UUID.test(v),
  via: (v) => /^(redirect|api|desktop|extension|code)$/.test(v),
  reason: (v) => /^[a-z0-9_]{1,40}$/.test(v),
  lang: (v) => /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(v),
  app: (v) => /^(claude|chatgpt|other)$/.test(v),
  store: (v) => /^(mac|windows|chrome|edge)$/.test(v),
};
const EVENT_NAME = /^mcp_setup_[a-z_]{1,28}$/;

export type Ga4Params = Partial<Record<keyof typeof PARAM_RULES | string, string | null | undefined>>;

export function ga4Enabled(env: Partial<Ga4Env> | null | undefined): boolean {
  return typeof env?.GA4_MP_API_SECRET === "string" && env.GA4_MP_API_SECRET.trim().length > 0;
}

/** SETUP_KPI.5 — the request body: allowlisted params only (anything else, or a value of the wrong shape, is dropped). */
export function ga4Payload(clientId: string, name: string, params: Ga4Params = {}): { client_id: string; events: { name: string; params: Record<string, string | number> }[] } | null {
  if (!EVENT_NAME.test(name) || !UUID.test(clientId)) return null;
  const clean: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) {
    const rule = PARAM_RULES[key];
    if (rule && typeof value === "string" && rule(value)) clean[key] = value;
  }
  // GA4 counts an event without engagement time but leaves it out of some reports; 1 ms is the usual server-side value.
  clean.engagement_time_msec = 1;
  return { client_id: clientId, events: [{ name, params: clean }] };
}

/**
 * SETUP_KPI.4 — send one event. Returns the send's promise (already handed to waitUntil when given), or null when off
 * or the event was refused. The promise never rejects.
 */
export function sendGa4(env: Partial<Ga4Env> | null | undefined, clientId: string, name: string, params: Ga4Params = {}, waitUntil?: WaitUntil): Promise<void> | null {
  if (!ga4Enabled(env)) return null;
  const payload = ga4Payload(clientId, name, params);
  if (!payload) return null;
  const url = `${GA4_ENDPOINT}?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${encodeURIComponent(env!.GA4_MP_API_SECRET!.trim())}`;
  const send = (async () => {
    try {
      const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(GA4_TIMEOUT_MS) : undefined;
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal });
      // The body is empty (2xx) whatever GA4 thought of the event; drain it so the connection is freed.
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // GA4 down, slow or refusing: the funnel loses one event, the request loses nothing.
    }
  })();
  try {
    waitUntil?.(send);
  } catch {
    // No execution context (tests, build): the promise still runs.
  }
  return send;
}

/** A random UUID (v4). */
export function randomUuid(): string {
  return crypto.randomUUID();
}

/**
 * SETUP_KPI.5 — a stable, opaque client id derived from a secret and a value the relay keeps (the setup ID): HMAC, shaped
 * as a v4 UUID. Google can't turn it back into the value, and no other system can compute it.
 */
export async function opaqueUuid(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`ga4-client-id:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
