/**
 * mcp-relay-i18n.* and mcp-connect-flow.SETUP_ID.7-8, SETUP_SIGNIN.9-11 — the setup page in every language, right to
 * left where needed, and the language and install click id carried from the website through Claude to the page.
 */
import { describe, expect, it } from "vitest";
import { languageDir, normalizeLanguage, RTL_LANGUAGES, getT, LANGUAGES } from "../app/i18n";
import { normalizeSetupRef, setupClaudeUrl, setupConnectorUrl, setupExtrasFrom } from "./setup-id";
import { CHROME_STORE_URL, DOWNLOAD_MAC_URL, EDGE_STORE_URL, installLink, primaryInstall } from "./setup-id-links";

const ORIGIN = "https://mcp.kaptionai.com";
const ID = "a".repeat(40);
const REF = "3f2b9c1e-6a1d-4c55-9b0e-2f1e8d7a6c43";

describe("mcp-relay-i18n.RTL", () => {
  it("mcp-relay-i18n.RTL.1 Hebrew and Arabic render right to left, everything else left to right", () => {
    expect([...RTL_LANGUAGES].sort()).toEqual(["ar", "he"]);
    for (const { code } of LANGUAGES) expect([code, languageDir(code)]).toEqual([code, code === "he" || code === "ar" ? "rtl" : "ltr"]);
  });

  it("mcp-relay-i18n.LANG.2 old and regional codes reach the new languages", () => {
    expect(normalizeLanguage("iw")).toBe("he");
    expect(normalizeLanguage("he-IL")).toBe("he");
    expect(normalizeLanguage("ar-SA")).toBe("ar");
    expect(normalizeLanguage("in")).toBe("id");
    expect(normalizeLanguage("ms_MY")).toBe("ms");
    expect(normalizeLanguage("ru-RU")).toBe("ru");
  });

  it("mcp-relay-i18n.LANG.3 the setup page's own strings are translated (not English) in every language", () => {
    const keys = ["setup.v2_title", "setup.install_heading", "setup.have_heading", "setup.install_after", "setup.open_app"];
    const en = getT("en");
    for (const { code } of LANGUAGES) {
      if (code === "en") continue;
      const t = getT(code);
      for (const key of keys) expect([code, key, t(key, { app: "Claude" }) !== en(key, { app: "Claude" })]).toEqual([code, key, true]);
    }
  });

  it("mcp-relay-i18n.LANG.4 matches the extension's UI languages (kext/src/in_whatsapp_popup/locales)", () => {
    // The extension's list, with its file names mapped (zh_CN → zh-CN).
    const extension = ["ar", "de", "en", "es", "fr", "he", "id", "it", "ja", "ms", "pt", "ru", "tr", "zh-CN", "zh-TW"];
    expect(LANGUAGES.map((l) => l.code).sort()).toEqual(extension.sort());
  });
});

describe("mcp-connect-flow.SETUP_ID.7-8 language and click id ride in the connector address", () => {
  it("SETUP_ID.7 the address keeps a supported language and drops anything else", () => {
    expect(setupConnectorUrl(ORIGIN, ID)).toBe(`${ORIGIN}/mcp?setup=${ID}`);
    expect(setupConnectorUrl(ORIGIN, ID, { lang: "pt-BR" })).toBe(`${ORIGIN}/mcp?setup=${ID}&lang=pt`);
    expect(setupConnectorUrl(ORIGIN, ID, { lang: "he" })).toBe(`${ORIGIN}/mcp?setup=${ID}&lang=he`);
    expect(setupConnectorUrl(ORIGIN, ID, { lang: "xx" })).toBe(`${ORIGIN}/mcp?setup=${ID}`);
    expect(setupConnectorUrl(ORIGIN, ID, { lang: "<script>" })).toBe(`${ORIGIN}/mcp?setup=${ID}`);
  });

  it("SETUP_ID.8 only a UUID click id is kept", () => {
    expect(normalizeSetupRef(REF.toUpperCase())).toBe(REF);
    expect(normalizeSetupRef("not-a-uuid")).toBeNull();
    expect(setupConnectorUrl(ORIGIN, ID, { lang: "es", ref: REF })).toBe(`${ORIGIN}/mcp?setup=${ID}&lang=es&ref=${REF}`);
    expect(setupConnectorUrl(ORIGIN, ID, { ref: "x" })).toBe(`${ORIGIN}/mcp?setup=${ID}`);
  });

  it("SETUP_ID.7-8 claude.ai's link carries the whole address", () => {
    const link = new URL(setupClaudeUrl(ORIGIN, ID, { lang: "ar", ref: REF }));
    expect(link.searchParams.get("connectorUrl")).toBe(`${ORIGIN}/mcp?setup=${ID}&lang=ar&ref=${REF}`);
  });

  it("SETUP_ID.7-8 the relay reads them back from /authorize's resource, setup addresses only", () => {
    expect(setupExtrasFrom(`${ORIGIN}/mcp?setup=${ID}&lang=zh_TW&ref=${REF}`)).toEqual({ lang: "zh-TW", ref: REF });
    expect(setupExtrasFrom(`${ORIGIN}/mcp?lang=pt`)).toEqual({ lang: null, ref: null });
    expect(setupExtrasFrom("not a url")).toEqual({ lang: null, ref: null });
  });
});

describe("mcp-connect-flow.SETUP_SIGNIN.9-10 install first", () => {
  it("SETUP_SIGNIN.9 the browser's own install leads: Edge, Chrome, else the desktop app for the system", () => {
    expect(primaryInstall("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0")).toBe("edge");
    expect(primaryInstall("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36")).toBe("chrome");
    expect(primaryInstall("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15")).toBe("mac");
    expect(primaryInstall("Mozilla/5.0 (Windows NT 10.0; rv:130.0) Gecko/20100101 Firefox/130.0")).toBe("windows");
  });

  it("SETUP_SIGNIN.10 every install link carries the attribution fields and the click id", () => {
    const chrome = new URL(installLink("chrome", "pt", REF));
    expect(chrome.origin + chrome.pathname).toBe(CHROME_STORE_URL);
    expect(Object.fromEntries(chrome.searchParams)).toEqual({
      utm_source: "mcp.kaptionai.com", utm_medium: "mcp-setup", utm_campaign: "pt", utm_content: "/authorize/setup", click_id: REF,
    });
    expect(installLink("edge", "en", null).startsWith(`${EDGE_STORE_URL}?`)).toBe(true);
    expect(new URL(installLink("mac", "he", null)).searchParams.has("click_id")).toBe(false);
    expect(installLink("mac", "he", null).startsWith(DOWNLOAD_MAC_URL)).toBe(true);
  });
});

describe("mcp-connect-source.RELAY", () => {
  it("mcp-connect-source.RELAY.2 a grant's source; setup grants from before count as website; others unknown", async () => {
    const { connectionSourceFrom } = await import("./connection-source");
    expect(connectionSourceFrom({ source: "kaption_app" })).toBe("kaption_app");
    expect(connectionSourceFrom({ source: "other_app" })).toBe("other_app");
    expect(connectionSourceFrom({ source: "website", setup: true })).toBe("website");
    expect(connectionSourceFrom({ setup: true })).toBe("website");
    expect(connectionSourceFrom({ source: "made-up" })).toBe("unknown");
    expect(connectionSourceFrom(undefined)).toBe("unknown");
  });
});
