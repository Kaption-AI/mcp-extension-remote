/**
 * mcp-custom-apps (Kaption-AI monorepo: features/mcp/mcp-custom-apps.feature.yaml) — "Your own app or website": each
 * account's own list of websites that may connect to it. Kaption keeps refusing websites it doesn't know
 * (mcp.ANOTHER_APP); a person adds theirs inside Kaption, where they are already signed in, so a sign-in link sent by a
 * stranger is not enough on its own.
 *
 * The list lives in the account's ApiKeys object (strongly consistent: a site added a second ago already works). Only
 * hosts are kept, matched exactly: no subdomains, so allowing my-app.workers.dev never allows other.workers.dev.
 */
import { classifyRedirectUri } from "./redirect-policy";
import { accountRefsForPhone } from "./phone-alias";
import type { Env } from "./types";

export const SITES_KEY = "custom-sites";
/** STORE.2 */
export const MAX_SITES = 10;

export interface AllowedSite {
  host: string;
  addedAt: number;
}

interface SiteStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

// ─── ADD.1-3 — what a person pasted ─────────────────────────────────────────────────────────────────────────────

export type SiteInput =
  | { ok: true; host: string }
  | { ok: false; code: "invalid_address" | "already_supported" };

/** Mail programs wrap links as google.com/url?q=<address>; the address inside is the one meant. */
function unwrapMailLink(url: URL): URL {
  if (!/^(www\.)?google\.com$/.test(url.hostname) || url.pathname !== "/url") return url;
  const inner = url.searchParams.get("q") ?? url.searchParams.get("url");
  try {
    return inner ? new URL(inner) : url;
  } catch {
    return url;
  }
}

/** ADD.1-3 — the host of a pasted address (any page of the app, its return address, or just the name). */
export function siteFromInput(input: unknown): SiteInput {
  const bad = { ok: false, code: "invalid_address" } as const;
  if (typeof input !== "string") return bad;
  const text = input.trim();
  if (!text || text.length > 2048 || /[\s\u0000-\u001f\u007f-\u009f]/.test(text)) return bad;
  let url: URL;
  try {
    url = unwrapMailLink(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`));
  } catch {
    return bad;
  }
  if (url.protocol !== "https:" || url.username || url.password) return bad;
  const host = url.hostname.toLowerCase();
  if (host.length > 253 || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^\d+(\.\d+){3}$/.test(host)) return bad;
  // Google's own redirector would hand a code to any address it is given.
  if (/^(www\.)?google\.com$/.test(host)) return bad;
  if (classifyRedirectUri(`https://${host}/`) !== null) return { ok: false, code: "already_supported" };
  return { ok: true, host };
}

// ─── STORE — the list, inside the account's object ──────────────────────────────────────────────────────────────

export class CustomSites {
  constructor(private readonly storage: SiteStorage, private readonly now: () => number = () => Date.now()) {}

  async list(): Promise<AllowedSite[]> {
    return (await this.storage.get<AllowedSite[]>(SITES_KEY)) ?? [];
  }

  async allow(host: string): Promise<{ ok: true; site: AllowedSite; added: boolean } | { ok: false; code: "too_many_sites" }> {
    const sites = await this.list();
    const existing = sites.find((s) => s.host === host);
    if (existing) return { ok: true, site: existing, added: false };
    if (sites.length >= MAX_SITES) return { ok: false, code: "too_many_sites" };
    const site = { host, addedAt: this.now() };
    await this.storage.put(SITES_KEY, [site, ...sites]);
    return { ok: true, site, added: true };
  }

  async remove(host: string): Promise<boolean> {
    const sites = await this.list();
    const rest = sites.filter((s) => s.host !== host);
    if (rest.length === sites.length) return false;
    await this.storage.put(SITES_KEY, rest);
    return true;
  }
}

export interface SitesObject {
  listSites(): Promise<AllowedSite[]>;
  allowSite(host: string): Promise<{ ok: true; site: AllowedSite; added: boolean } | { ok: false; code: "too_many_sites" }>;
  removeSite(host: string): Promise<boolean>;
}

export function sitesFor(env: Pick<Env, "API_KEYS">, accountRef: string): SitesObject {
  if (!env.API_KEYS) throw new Error("custom sites store not bound");
  return env.API_KEYS.get(env.API_KEYS.idFromName(`keys:${accountRef}`)) as unknown as SitesObject;
}

/** GATE.1 — is this exact host on the phone's own list (either written form of the line). Any failure is a no. */
export async function siteAllowedForPhone(
  env: Pick<Env, "API_KEYS" | "PHONE_REF_SECRET">,
  phone: string | null | undefined,
  host: string,
): Promise<boolean> {
  if (!phone || !env.API_KEYS) return false;
  try {
    for (const ref of await accountRefsForPhone(phone, env.PHONE_REF_SECRET)) {
      if ((await sitesFor(env, ref).listSites()).some((s) => s.host === host)) return true;
    }
  } catch (error) {
    console.error("[custom-sites] lookup failed:", error instanceof Error ? error.message : error);
  }
  return false;
}
