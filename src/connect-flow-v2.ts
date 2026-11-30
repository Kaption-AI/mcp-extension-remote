/**
 * mcp-connect-flow (Kaption's features/mcp/mcp-connect-flow.feature.yaml) — the relay's half of MCP Connect Flow v2.
 *
 *   CLAUDE.3, CHATGPT.2  /connect?go=1 remembers the code, then replaces itself with the app: claude.ai's Add custom
 *                        connector filled in, or ChatGPT's connector settings (its address was copied by Kaption).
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

/** CHATGPT.2 — ChatGPT's connector settings; its New connector form stays as ChatGPT draws it. */
export const CHATGPT_CONNECTORS_URL = "https://chatgpt.com/#settings/Connectors";

/** CLAUDE.3, CHATGPT.2 — where a go=1 page goes once the code is remembered (the number's own address, CLOUD_RELAY.19). */
export function goDestination(app: GoApp, origin: string, masked: string | null | undefined): string {
  return app === "claude" ? claudePrefillUrl(connectorAddress(origin, masked)) : CHATGPT_CONNECTORS_URL;
}

/** CLAUDE.1 — the go=1 page's app, or null for any other /connect link (today's page, unchanged). */
export function goApp(search: string): GoApp | null {
  const params = new URLSearchParams(search);
  if (params.get("go") !== "1") return null;
  const app = params.get("app");
  return app === "claude" || app === "chatgpt" ? app : null;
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
