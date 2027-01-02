/**
 * mcp-chatgpt-plugin (Kaption's features/mcp/mcp-chatgpt-plugin.feature.yaml) — the relay's half of connecting through
 * Kaption's official ChatGPT plugin.
 *
 *   RELAY.1-3   MCP_CHATGPT_PLUGIN: a /connect?app=chatgpt&go=1&plugin=1 link (made only by Kaption's MCP_CHATGPT_PLUGIN
 *               flag) leaves for the plugin's page once the code is remembered. Any other link keeps today's page.
 *   RELAY.4-5   MCP_CHATGPT_PLUGIN_DEFAULT: older versions' ChatGPT links, without plugin=1, leave for it too.
 *   COLD.1-8    MCP_CHATGPT_SETUP: someone who pressed Connect in ChatGPT with no Kaption code in this browser gets the
 *               setup sign-in (Install Kaption, then approve). The plugin's address is the same for everyone, so it can
 *               carry no setup ID: the relay makes one for that page opening.
 */
import { mintSetupId, setupSignInOn, takeMint } from "./setup-id";
import type { Env } from "./types";

/** COLD.3 — set by /setup/chatgpt?preview=1: this browser sees the page while MCP_CHATGPT_SETUP is "off". No code, no phone. */
export const CHATGPT_SETUP_PREVIEW_COOKIE = "kaption_chatgpt_setup";
export const CHATGPT_SETUP_PREVIEW_MAX_AGE = 86_400;

/** COLD.2 — set only by the relay on /authorize: the app named Kaption's plain address (no account, phone or setup ID). */
export const PLAIN_ADDRESS_PARAM = "_plain";

const word = (value: string | undefined) => (value ?? "").trim().toLowerCase();

/** RELAY.1 — "on" (honours links that ask for the plugin); anything else ignores them, and the page shows the manual steps. */
export function chatgptPluginOn(envValue: string | undefined): boolean {
  return word(envValue) === "on";
}

/** RELAY.1, 4 — what the /connect page asked for (pluginAsk): plugin=1 needs the first switch, an older link needs both. */
export function pluginAllowed(ask: unknown, plugin: string | undefined, byDefault: string | undefined): boolean {
  if (!chatgptPluginOn(plugin)) return false;
  return ask === true || (ask === "default" && word(byDefault) === "on");
}

/** COLD.3 — "on": everyone; "off" or unset: only a preview browser; "kill": nobody. */
export function chatgptSetupOn(envValue: string | undefined, previewCookie: string | undefined): boolean {
  const value = word(envValue);
  if (value === "on") return true;
  return value !== "kill" && previewCookie === "1";
}

/**
 * COLD.2 — whether /authorize's `resource` names Kaption's plain address and nothing else: a second number's ?account= is
 * not plain, and with no address named the relay can't tell, so today's page shows.
 */
export function plainAddress(url: URL): boolean {
  const named = url.searchParams.getAll("resource");
  return named.length > 0 && named.every((value) => {
    try {
      return new URL(value).search === "";
    } catch {
      return false;
    }
  });
}

export interface ColdVisit {
  /** The host the sign-in returns to, from the relay-signed request (redirectDestination). */
  destination: string | null;
  /** The relay's own PLAIN_ADDRESS_PARAM. */
  plain: boolean;
  /** This browser already has a working Kaption code: it gets today's Connect page. */
  remembered: boolean;
  previewCookie: string | undefined;
  ip: string;
}

/**
 * COLD.1-6 — a setup ID for this page opening, or null for today's page. Only for a sign-in that returns to chatgpt.com
 * itself (never the app's chosen name), and within the same per-network limit as the website's setup links.
 */
export async function coldSetupId(
  env: Pick<Env, "OAUTH_KV" | "EPHEMERAL_STATE_SECRET" | "MCP_CHATGPT_SETUP" | "MCP_SETUP_ID">,
  visit: ColdVisit,
): Promise<string | null> {
  if (visit.remembered || !visit.plain || visit.destination !== "chatgpt.com") return null;
  if (!chatgptSetupOn(env.MCP_CHATGPT_SETUP, visit.previewCookie)) return null;
  const info = await mintSetupId(env.EPHEMERAL_STATE_SECRET, { plugin: true, preview: word(env.MCP_CHATGPT_SETUP) !== "on" });
  if (!setupSignInOn(env.MCP_SETUP_ID, info)) return null;
  const limit = await takeMint(env.OAUTH_KV, visit.ip);
  return limit.allowed ? info.id : null;
}
