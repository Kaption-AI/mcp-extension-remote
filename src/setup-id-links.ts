/**
 * mcp-connect-flow.SETUP_SIGNIN.2-4 — what the setup sign-in page links to. Kept free of server imports: the page is a
 * client component. The Kaption app's side of these contracts lives in Kaption-AI/kaptionai (desktop
 * src/main/mcpSetupClaimLink.ts, kext src/background/mcpSetupExternal.ts).
 */

/** SETUP_APP.1 — the desktop app's link: comes forward and shows the approve prompt for this attempt. */
export function claimLink(setupId: string, attemptId: string): string {
  return `kaption://claim?setup=${encodeURIComponent(setupId)}&attempt=${encodeURIComponent(attemptId)}`;
}

/**
 * SETUP_APP.3 — the Kaption extension's store IDs (Chrome Web Store, Edge Add-ons). A tester's unpacked build can be
 * added on this browser with localStorage "kaption_ext_id" (the extension still checks who is asking).
 */
export const KAPTION_EXTENSION_IDS = ["iinbhdejcemjafkabjokgeaffgnmijbh", "gdgohknecjblcncbokbhpaebebmeiidk"] as const;
export const EXTRA_EXTENSION_ID_KEY = "kaption_ext_id";

/** SETUP_APP.3 — the messages the page sends the extension (chrome.runtime.sendMessage, externally_connectable). */
export const SETUP_PING = "kaption-setup-ping";
export const SETUP_SHOW = "kaption-setup-show";

/** SETUP_SIGNIN.3 — where Install Kaption to finish points. */
export const DOWNLOAD_MAC_URL = "https://kaptionai.com/desktop/download/";
export const DOWNLOAD_WINDOWS_URL = "https://kaptionai.com/desktop/download/windows/";
export const CHROME_STORE_URL = "https://chromewebstore.google.com/detail/audio-to-text-in-whatsapp/iinbhdejcemjafkabjokgeaffgnmijbh";
/** SETUP_SIGNIN.9 — the Edge Add-ons listing (the second id in KAPTION_EXTENSION_IDS). */
export const EDGE_STORE_URL = "https://microsoftedge.microsoft.com/addons/detail/gdgohknecjblcncbokbhpaebebmeiidk";

export type InstallTarget = "chrome" | "edge" | "mac" | "windows";

/**
 * SETUP_SIGNIN.9 — the install button that leads, from the browser this page is open in: Edge → the Edge listing,
 * another Chromium browser → Chrome's, anything else (Safari, Firefox) → the desktop app for the computer's system.
 */
export function primaryInstall(userAgent: string): InstallTarget {
  const ua = userAgent || "";
  if (/\bEdg\//.test(ua)) return "edge";
  if (/\b(Chrome|Chromium|CriOS)\//.test(ua) && !/\bOPR\//.test(ua)) return "chrome";
  return /Windows/i.test(ua) ? "windows" : "mac";
}

/**
 * SETUP_SIGNIN.10, mcp-relay-i18n.HOP.3 — every install link carries where it came from, in the website's install
 * attribution format (utm_campaign = page language, utm_content = page path), plus the website's click id when the
 * setup address brought one.
 */
export function installLink(target: InstallTarget, lang: string, ref: string | null): string {
  const base = target === "chrome" ? CHROME_STORE_URL : target === "edge" ? EDGE_STORE_URL : target === "mac" ? DOWNLOAD_MAC_URL : DOWNLOAD_WINDOWS_URL;
  const url = new URL(base);
  url.searchParams.set("utm_source", "mcp.kaptionai.com");
  url.searchParams.set("utm_medium", "mcp-setup");
  url.searchParams.set("utm_campaign", lang);
  url.searchParams.set("utm_content", "/authorize/setup");
  if (ref) url.searchParams.set("click_id", ref);
  return url.toString();
}

/** SETUP_SIGNIN.11 — the page notices an extension installed after it opened by reloading itself, at most this often. */
export const INSTALL_RELOADS_MAX = 3;
export const INSTALL_FLAG_KEY = "kaption_setup_install";

/** SETUP_SIGNIN.6 — how often the page asks whether Kaption approved. */
export const POLL_MS = 2000;
/** SETUP_SIGNIN.3 — the page still has focus this long after Open Kaption: the app is probably not installed. */
export const NO_APP_AFTER_MS = 2000;

/** SETUP_APP.3 — how long the page waits for the extension's answer to "show" (it may open WhatsApp Web first). */
export const SHOW_WAIT_MS = 65_000;
