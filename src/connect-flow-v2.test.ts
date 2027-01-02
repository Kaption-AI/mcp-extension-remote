/**
 * mcp-connect-flow — the relay's half of MCP Connect Flow v2 (Kaption's features/mcp/mcp-connect-flow.feature.yaml):
 * the go=1 page's destinations, the gate, and the sign-in screens with v2 on and off.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SignIn from "../app/authorize/SignIn";
import ChatgptSteps from "../app/connect/ChatgptSteps";
import { LANGUAGES, resources } from "../app/i18n";
import {
  CHATGPT_PLUGINS_URL,
  CHATGPT_STEP_KEYS,
  CONNECT_V2_COOKIE,
  GO_PASTE_AFTER_MS,
  GO_WAIT_MS,
  OPENER_ORIGIN,
  claudePrefillUrl,
  goApp,
  goDestination,
  goLeaves,
  pasteHintKey,
  rememberLogLine,
  signInV2,
} from "./connect-flow-v2";

const ORIGIN = "https://mcp.kaptionai.com";
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const signIn = (props: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(SignIn, {
      oauthReqInfo: "signed",
      rememberedFor: null,
      appName: "Claude",
      destination: "claude.ai",
      ...props,
    } as any),
  );

describe("mcp-connect-flow.CLAUDE.3, CHATGPT.10 the go=1 page's destination", () => {
  it("mcp-connect-flow.CLAUDE.3 claude.ai's Add custom connector, filled in with the number's address", () => {
    expect(claudePrefillUrl(`${ORIGIN}/mcp`)).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Kaption&connectorUrl=https%3A%2F%2Fmcp.kaptionai.com%2Fmcp",
    );
    expect(goDestination("claude", ORIGIN, "+1 ••• 0123")).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Kaption&connectorUrl=https%3A%2F%2Fmcp.kaptionai.com%2Fmcp%3Faccount%3D0123",
    );
    expect(goDestination("claude", ORIGIN, null)).toBe(claudePrefillUrl(`${ORIGIN}/mcp`));
  });

  it("mcp-connect-flow.CHATGPT.10 ChatGPT's Plugins page", () => {
    expect(goDestination("chatgpt", ORIGIN, "+1 ••• 0123")).toBe(CHATGPT_PLUGINS_URL);
    expect(CHATGPT_PLUGINS_URL).toBe("https://chatgpt.com/plugins");
  });

  it("mcp-connect-flow.FLAG.3 only go=1 with claude or chatgpt is the new page; every other /connect link is today's", () => {
    expect(goApp("?app=claude&go=1&lang=es")).toBe("claude");
    expect(goApp("?app=chatgpt&go=1")).toBe("chatgpt");
    expect(goApp("?app=claude")).toBeNull();
    expect(goApp("?app=other&go=1")).toBeNull();
    expect(goApp("?app=claude&go=2")).toBeNull();
    expect(goApp("")).toBeNull();
  });

  it("mcp-connect-flow.SAFETY.1 the page drops its opener and tells only WhatsApp Web that it opened", () => {
    expect(OPENER_ORIGIN).toBe("https://web.whatsapp.com");
    const whole = readFileSync(path.resolve(__dirname, "../app/connect/page.tsx"), "utf8");
    const split = whole.indexOf("function goFlow");
    // Every way out of the page drops the opener first: the links without go=1, then the go=1 flow.
    const plain = whole.slice(0, split);
    expect(plain.indexOf("window.opener = null")).toBeGreaterThan(0);
    expect(plain.indexOf("window.location.replace(")).toBeGreaterThan(plain.indexOf("window.opener = null"));
    const page = whole.slice(split);
    const posted = page.indexOf("window.opener?.postMessage(OPENER_MESSAGE, OPENER_ORIGIN)");
    const dropped = page.indexOf("window.opener = null");
    const left = page.indexOf("window.location.replace(goDestination(");
    expect(posted).toBeGreaterThan(0);
    expect(dropped).toBeGreaterThan(posted);
    expect(left).toBeGreaterThan(dropped);
    // The opener is dropped only once the code arrived (Kaption's tab navigates this page to set #c=…).
    const goFlowSrc = page.slice(page.indexOf("function goFlow"));
    expect(goFlowSrc.indexOf("window.opener = null")).toBeGreaterThan(goFlowSrc.indexOf('fetch("/connect/remember"'));
    // SAFETY.2 — the code leaves the address bar before it is sent anywhere.
    const goFlow = page.slice(page.indexOf("function goFlow"));
    expect(goFlow.indexOf("replaceState")).toBeLessThan(goFlow.indexOf('fetch("/connect/remember"'));
    expect(goFlow).toContain("v2: true");
  });
});

describe("mcp-connect-flow.CLAUDE.7 the go=1 page is never a dead end", () => {
  const page = readFileSync(path.resolve(__dirname, "../app/connect/page.tsx"), "utf8");
  const goFlow = page.slice(page.indexOf("function goFlow"), page.indexOf("const other = appId"));

  it("mcp-connect-flow.CLAUDE.7 keeps the opener until the code is in (dropping it on load lost Kaption's hand-off)", () => {
    const beforeTake = goFlow.slice(0, goFlow.indexOf("const take"));
    expect(beforeTake).not.toContain("window.opener = null");
  });

  it("mcp-connect-flow.CLAUDE.7 offers the Kaption code field after a few seconds, and says so before Kaption gives up", () => {
    expect(GO_PASTE_AFTER_MS).toBeLessThanOrEqual(10_000);
    // Kaption's handshake waits up to 90 s; the page says it got nothing just after that.
    expect(GO_WAIT_MS).toBeGreaterThanOrEqual(90_000);
    expect(GO_WAIT_MS).toBeLessThanOrEqual(120_000);
    expect(goFlow).toContain("setPasteOpen(true), GO_PASTE_AFTER_MS");
  });

  it("mcp-connect-flow.CLAUDE.7 the timeout keeps the field usable, and a pasted code takes Kaption's own path", () => {
    const timeout = goFlow.slice(goFlow.indexOf("const timer"), goFlow.indexOf("GO_WAIT_MS);"));
    expect(timeout).not.toContain("done = true");
    expect(timeout).toContain("setPasteOpen(true)");
    expect(page).toContain('data-testid="connect-go-paste"');
    expect(page).toContain("window.location.hash = `c=${encodeURIComponent(code)}`");
    // A refused code lets the person try another.
    expect(goFlow.match(/done = false;\s*setPasteOpen\(true\)/g)?.length).toBe(2);
  });
});

describe("mcp-connect-flow.FLAG.3 the v2 sign-in gate", () => {
  it("mcp-connect-flow.FLAG.3 on with MCP_CONNECT_SIGNIN_V2 = on, or a browser that came through the new flow; off otherwise", () => {
    expect(signInV2(undefined, undefined)).toBe(false);
    expect(signInV2("off", undefined)).toBe(false);
    expect(signInV2("", "0")).toBe(false);
    expect(signInV2("on", undefined)).toBe(true);
    expect(signInV2(" ON ", undefined)).toBe(true);
    expect(signInV2("off", "1")).toBe(true);
    expect(CONNECT_V2_COOKIE).toBe("kaption_connect_v2");
  });

  it("mcp-connect-flow.FLAG.3 the relay ships with the switch off", () => {
    const wrangler = readFileSync(path.resolve(__dirname, "../wrangler.template.jsonc"), "utf8");
    expect(wrangler).toContain('"MCP_CONNECT_SIGNIN_V2": "off"');
  });

  it("mcp-connect-flow.SIGNIN.2 the hint names Kaption's waiting screen for Claude and ChatGPT only", () => {
    expect(pasteHintKey(false, false, "Claude")).toBe("signin.paste_hint");
    expect(pasteHintKey(false, true, "evil.example")).toBe("signin.paste_hint_other");
    expect(pasteHintKey(true, false, "Claude")).toBe("signin.paste_hint_v2");
    expect(pasteHintKey(true, false, "ChatGPT")).toBe("signin.paste_hint_v2");
    expect(pasteHintKey(true, false, "Claude Code")).toBe("signin.paste_hint_v2_any");
    expect(pasteHintKey(true, true, "claude")).toBe("signin.paste_hint_v2_any");
  });
});

describe("mcp-connect-flow.SIGNIN the sign-in screens", () => {
  it("mcp-connect-flow.SIGNIN.1 v2 with a remembered code: who it is for, Not you?, Connect, and no phone link", () => {
    const html = signIn({ v2: true, rememberedFor: "+1 ••• 0123" });
    const t = text(html);
    expect(t).toContain("Claude will use Kaption on WhatsApp +1 ••• 0123 .");
    expect(t).toContain("Not you?");
    expect(t).toContain("Connect");
    expect(t).not.toContain("Use my phone number instead");
    expect(t).not.toContain("Use my number instead");
    expect(html).not.toContain('id="connectCode"');
  });

  it("mcp-connect-flow.SIGNIN.2-3 v2 without one: one Kaption code field pointing to the waiting screen, Continue, a small Use my number instead", () => {
    const html = signIn({ v2: true });
    const t = text(html);
    expect(html).toContain('id="connectCode"');
    expect(t).toContain("Paste the code Kaption shows on its “Waiting for Claude” screen.");
    expect(t).toContain("Continue");
    expect(html).toMatch(/data-testid="signin-use-number"[^>]*text-xs/);
    expect(t).toContain("Use my number instead");
    expect(t).not.toContain("Use my phone number instead");
  });

  it("mcp-connect-flow.FLAG.3 v2 off: today's page exactly (Connect, Use my phone number instead, today's hint)", () => {
    const remembered = text(signIn({ rememberedFor: "+1 ••• 0123" }));
    expect(remembered).toContain("Use my phone number instead");
    const pasted = signIn({});
    expect(text(pasted)).toContain("Paste the code Kaption shows in WhatsApp, under Kaption → AI Connectors → Add to Claude or ChatGPT.");
    expect(text(pasted)).toContain("Use my phone number instead");
    expect(text(pasted)).not.toContain("Continue");
    expect(pasted).not.toContain("signin-use-number");
  });
});

describe("mcp-connect-flow.CHATGPT.8-13 ChatGPT's go=1 page stays and shows the steps", () => {
  const page = readFileSync(path.resolve(__dirname, "../app/connect/page.tsx"), "utf8");
  const goFlowSrc = page.slice(page.indexOf("function goFlow"));
  const address = `${ORIGIN}/mcp?account=0123`;
  const en = resources.en;
  const html = renderToStaticMarkup(createElement(ChatgptSteps, { address, openUrl: goDestination("chatgpt", ORIGIN, "+1 ••• 0123") }));
  const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const shown = decode(text(html));

  it("mcp-connect-flow.CLAUDE.3, CHATGPT.8 only Claude's go=1 page leaves by itself; ChatGPT's stays", () => {
    expect(goLeaves("claude")).toBe(true);
    expect(goLeaves("chatgpt")).toBe(false);
    // The only navigation away is gated by goLeaves, after the opener is dropped (SAFETY.1).
    expect(goFlowSrc.match(/window\.location\.replace\(/g)).toHaveLength(1);
    expect(goFlowSrc).toContain("if (goLeaves(going, viaPlugin)) window.location.replace(goDestination(going, start.origin, data.masked, viaPlugin));");
    expect(goFlowSrc.indexOf("window.opener = null")).toBeLessThan(goFlowSrc.indexOf("if (goLeaves(going, viaPlugin))"));
    // CHATGPT.8 — the page still tries the silent copy, and shows the steps once the code is remembered.
    expect(goFlowSrc).toContain("navigator.clipboard?.writeText(address)");
    expect(page).toContain('const chatgptSteps = go === "chatgpt" && state === "ready" && !plugin;');
    expect(page).toContain("{chatgptSteps && <ChatgptSteps");
    expect(page).toContain('chatgptSteps ? t("connect.chatgpt_title")');
    // "Opening ChatGPT…" would be untrue: only a page that leaves says it.
    expect(page).toContain('go && state === "ready" && goLeaves(go, plugin) &&');
  });

  it("mcp-connect-flow.CHATGPT.8 the title, the intro and the address with Copy address", () => {
    expect(en["connect.chatgpt_title"]).toBe("Add Kaption to ChatGPT");
    expect(en["connect.chatgpt_intro"]).toBe("Copy this address and paste it in ChatGPT.");
    expect(shown).toContain(en["connect.chatgpt_intro"]);
    expect(html).toContain(`value="${address.replace(/&/g, "&amp;")}"`);
    expect(html).toMatch(/data-testid="connect-chatgpt-copy"[^>]*>Copy address</);
    expect(en["connect.chatgpt_copied"]).toBe("Copied!");
  });

  it("mcp-connect-flow.CHATGPT.9 three numbered steps (Plugins → + → Add custom MCP server), the same on the plain app=chatgpt page", () => {
    expect(CHATGPT_STEP_KEYS).toHaveLength(3);
    const items = [...html.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => decode(m[1]));
    expect(items).toEqual(CHATGPT_STEP_KEYS.map((key) => en[key]));
    expect(items).toEqual([
      "In ChatGPT, open Plugins, click + and choose Add custom MCP server.",
      "Paste the address, name it Kaption, choose OAuth, accept the warning and click Create.",
      "Click Connect on Kaption's page. Then ask ChatGPT about your WhatsApp.",
    ]);
    expect(html).toMatch(/<ol[^>]*data-testid="connect-chatgpt-step-list"/);
    expect(page).toContain("steps: CHATGPT_STEP_KEYS,");
    // No step key is left over from the longer versions.
    expect(Object.keys(en).filter((k) => k.startsWith("connect.chatgpt_step")).sort()).toEqual([...CHATGPT_STEP_KEYS].sort());
  });

  it("mcp-connect-flow.CHATGPT.10 Open ChatGPT Plugins opens chatgpt.com/plugins in a new tab, and copies again", () => {
    expect(html).toMatch(
      new RegExp(`<a href="${CHATGPT_PLUGINS_URL.replace(/[.#/]/g, "\\$&")}" target="_blank" rel="noopener noreferrer" data-testid="connect-chatgpt-open"[^>]*>Open ChatGPT Plugins</a>`),
    );
    const steps = readFileSync(path.resolve(__dirname, "../app/connect/ChatgptSteps.tsx"), "utf8");
    expect(steps.slice(steps.indexOf("href={openUrl}"))).toMatch(/^href=\{openUrl\}[\s\S]*?onClick=\{\(\) => \{ void copy\(\); \}\}/);
    // The plain app=chatgpt page opens the same page.
    expect(page).toContain("open: CHATGPT_PLUGINS_URL,");
  });

  it("mcp-connect-flow.CHATGPT.11 the hint is plain text, with no way out to Claude", () => {
    expect(en["connect.chatgpt_help"]).toBe("Don't see Add custom MCP server? It's on the web, on paid plans only.");
    expect(html).toMatch(/<p[^>]*data-testid="connect-chatgpt-help">[^<]*<\/p>/);
    expect(shown.endsWith(en["connect.chatgpt_help"])).toBe(true);
    expect(html).not.toContain("claude.ai");
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it("mcp-connect-flow.CHATGPT.12, KPI.4 the remember line names the app, never more", () => {
    expect(goFlowSrc).toContain("JSON.stringify({ code, v2: true, app: going, ...(ask ? { plugin: ask } : {}) })");
    expect(rememberLogLine("chatgpt")).toBe("[connect_v2] remember ok app=chatgpt");
    expect(rememberLogLine("claude")).toBe("[connect_v2] remember ok app=claude");
    expect(rememberLogLine("+15551230123")).toBe("[connect_v2] remember ok");
    expect(rememberLogLine(undefined)).toBe("[connect_v2] remember ok");
  });

  it("mcp-connect-flow.CHATGPT.13 ChatGPT's wait never says ChatGPT opens by itself; Claude's wait is unchanged", () => {
    expect(en["connect.chatgpt_working"]).toBe("Getting Kaption's address for ChatGPT…");
    expect(en["connect.chatgpt_working"]).not.toMatch(/open/i);
    expect(page).toContain('go === "chatgpt" ? t("connect.chatgpt_working") : go ? t("connect.go_working", { app: APPS[go].name })');
    expect(en["connect.go_working"]).toBe("Kaption is confirming it's you on WhatsApp. {{app}} opens in a moment.");
  });

  it.each(LANGUAGES.map((l) => l.code).filter((c) => c !== "en"))(
    "mcp-relay-i18n — %s translates the ChatGPT page and keeps the product names",
    (code) => {
      const dict = resources[code];
      const keys = Object.keys(en).filter((k) => k.startsWith("connect.chatgpt_"));
      expect(keys).toHaveLength(10);
      for (const key of keys.filter((k) => k !== "connect.chatgpt_copied")) expect(dict[key], `${code} ${key}`).not.toBe(en[key]);
      expect(dict["connect.chatgpt_title"]).toContain("Kaption");
      expect(dict["connect.chatgpt_title"]).toContain("ChatGPT");
      expect(dict["connect.chatgpt_intro"]).toContain("ChatGPT");
      expect(dict["connect.chatgpt_step1"]).toContain("Plugins");
      expect(dict["connect.chatgpt_step1"]).toContain("Add custom MCP server");
      expect(dict["connect.chatgpt_step2"]).toContain("Kaption");
      expect(dict["connect.chatgpt_step2"]).toContain("OAuth");
      expect(dict["connect.chatgpt_step2"]).toContain("Create");
      expect(dict["connect.chatgpt_step3"]).toContain("Kaption");
      expect(dict["connect.chatgpt_step3"]).toContain("ChatGPT");
      expect(dict["connect.chatgpt_open"]).toContain("Plugins");
      expect(dict["connect.chatgpt_help"]).toContain("Add custom MCP server");
      expect(JSON.stringify(dict)).not.toContain("Developer mode");
      expect(dict["connect.chatgpt_step4"]).toBeUndefined();
      expect(dict["connect.chatgpt_step5"]).toBeUndefined();
    },
  );
});
