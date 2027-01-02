/**
 * mcp-connect-flow (Kaption's features/mcp/mcp-connect-flow.feature.yaml) — the relay's half of MCP Connect Flow v2.
 *
 *   CLAUDE.3             /connect?go=1&app=claude remembers the code, then replaces itself with claude.ai's Add custom
 *                        connector filled in.
 *   CHATGPT.8-13         /connect?go=1&app=chatgpt remembers the code and stays: the address with Copy, ChatGPT's steps
 *                        (three, Plugins → + → Add custom MCP server), Open ChatGPT Plugins in a new tab, and a
 *                        plain-text hint.
 *   mcp-chatgpt-plugin.RELAY.1-3  …&plugin=1 (Kaption's MCP_CHATGPT_PLUGIN): the ChatGPT page leaves for Kaption's plugin.
 *   mcp-chatgpt-plugin.RELAY.4-5  The same for older versions' links without plugin=1 (MCP_CHATGPT_PLUGIN_DEFAULT).
 *   FLAG.3               Only the flag-on extension makes go=1 links; the new sign-in screens show only to a browser that
 *                        came through one (the kaption_connect_v2 cookie) or with MCP_CONNECT_SIGNIN_V2 = "on".
 *   SIGNIN.1-4           What the sign-in page shows in v2.
 *
 * Kept free of server imports: the /connect page (a client component) uses it.
 */
import { connectorAddress } from "./connector-address";

/** FLAG.3 — set by /connect/remember for a go=1 page, read by /authorize. A marker only: no code, no phone. */
export const CONNECT_V2_COOKIE = "kaption_connect_v2";
/** 30 days: the owner's browser keeps the v2 sign-in after using the new flow once. */
export const CONNECT_V2_COOKIE_MAX_AGE = 30 * 86_400;

export type GoApp = "claude" | "chatgpt";

/** CLAUDE.3 — claude.ai's own link that opens Add custom connector with the name and address set. */
export function claudePrefillUrl(address: string): string {
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Kaption&connectorUrl=${encodeURIComponent(address)}`;
}

/**
 * CHATGPT.10 — ChatGPT's Plugins page (opened in a new tab), where + → Add custom MCP server lives since ChatGPT dropped
 * Developer mode (~Oct 2026; web only, paid plans). Its form stays as ChatGPT draws it.
 */
export const CHATGPT_PLUGINS_URL = "https://chatgpt.com/plugins";

/** mcp-chatgpt-plugin.RELAY.2 — Kaption's published plugin in ChatGPT: one Connect button, no address to paste. */
export const CHATGPT_PLUGIN_URL = "https://chatgpt.com/plugins/plugin_asdk_app_6ac31b8a40108191a3106c8b9b0c4c58";

/** mcp-chatgpt-plugin.RELAY.1 — a ChatGPT go=1 link that asks for the plugin (the relay's switch still decides). */
export function goPlugin(search: string): boolean {
  return goApp(search) === "chatgpt" && new URLSearchParams(search).get("plugin") === "1";
}

/**
 * mcp-chatgpt-plugin.RELAY.4-5 — Kaption before 0.99.80 makes ChatGPT links without plugin=1; they go to the plugin too.
 * Newer versions' "Set up manually" makes the very same link, after this browser was sent to the plugin. So a browser
 * sent there within the hour gets the manual steps: that keeps a second number, and workspaces that block plugins, working.
 */
export const PLUGIN_SENT_KEY = "kaption_chatgpt_plugin_sent";
export const PLUGIN_SENT_MS = 60 * 60_000;

/** What /connect asks the relay for: true (the link says plugin=1), "default" (an older link), or null (the manual page). */
export function pluginAsk(search: string, sentAt: string | null, now: number): true | "default" | null {
  if (new URLSearchParams(search).get("app") !== "chatgpt") return null;
  if (goPlugin(search)) return true;
  const age = now - Number(sentAt ?? NaN);
  return age >= 0 && age < PLUGIN_SENT_MS ? null : "default";
}

/** CLAUDE.3, CHATGPT.10 — the app's page for a go=1 page once the code is remembered (the number's own address, CLOUD_RELAY.19). */
export function goDestination(app: GoApp, origin: string, masked: string | null | undefined, plugin = false): string {
  if (app === "claude") return claudePrefillUrl(connectorAddress(origin, masked));
  return plugin ? CHATGPT_PLUGIN_URL : CHATGPT_PLUGINS_URL;
}

/**
 * CLAUDE.3, CHATGPT.8 — whether a go=1 page leaves for the app by itself once the code is remembered. Only Claude's:
 * claude.ai takes the address in its link, while ChatGPT has no such form, so its page stays and shows the steps —
 * except through the plugin (mcp-chatgpt-plugin.RELAY.2), which needs no address.
 */
export function goLeaves(app: GoApp, plugin = false): boolean {
  return app === "claude" || plugin;
}

/** CHATGPT.9 — ChatGPT's three steps, on the go=1 page and on the plain app=chatgpt page alike. */
export const CHATGPT_STEP_KEYS = [
  "connect.chatgpt_step1",
  "connect.chatgpt_step2",
  "connect.chatgpt_step3",
] as const;

/** CLAUDE.1 — the go=1 page's app, or null for any other /connect link (today's page, unchanged). */
export function goApp(search: string): GoApp | null {
  const params = new URLSearchParams(search);
  if (params.get("go") !== "1") return null;
  const app = params.get("app");
  return app === "claude" || app === "chatgpt" ? app : null;
}

/**
 * KPI.4, CHATGPT.12 — the relay's remember line for a go=1 page, with its app when it is one of the two (an enum, never a
 * code, phone or address); "[connect_v2] remember ok" stays its prefix.
 */
export function rememberLogLine(app: unknown): string {
  return app === "claude" || app === "chatgpt" ? `[connect_v2] remember ok app=${app}` : "[connect_v2] remember ok";
}

/** KPI.2, SAFETY.1 — the only window told that the page opened. */
export const OPENER_ORIGIN = "https://web.whatsapp.com";
export const OPENER_MESSAGE = { type: "kaption-connect-v2", step: "page" } as const;

/** How long a go=1 page waits for Kaption to send the code before saying so (Kaption's handshake gives up after 90 s). */
export const GO_WAIT_MS = 95_000;

/** CLAUDE.7 — when the go=1 page also offers the "Kaption code" field, so nobody waits with no way forward. */
export const GO_PASTE_AFTER_MS = 8_000;

/** FLAG.3 — the v2 sign-in: the relay's switch, or a browser that came through the new flow. */
export function signInV2(envValue: string | undefined, cookieValue: string | undefined): boolean {
  return (envValue ?? "").trim().toLowerCase() === "on" || cookieValue === "1";
}

/** SIGNIN.2 — the hint over the code field: Kaption's waiting screen names Claude and ChatGPT; other apps get none. */
export function pasteHintKey(v2: boolean, unknownHost: boolean, appName: string | null): string {
  if (!v2) return unknownHost ? "signin.paste_hint_other" : "signin.paste_hint";
  const name = (appName ?? "").trim();
  return !unknownHost && (/^claude(\.ai)?$/i.test(name) || /^chatgpt\b/i.test(name)) ? "signin.paste_hint_v2" : "signin.paste_hint_v2_any";
}
