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
import {
  CHATGPT_CONNECTORS_URL,
  CONNECT_V2_COOKIE,
  OPENER_ORIGIN,
  claudePrefillUrl,
  goApp,
  goDestination,
  pasteHintKey,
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

describe("mcp-connect-flow.CLAUDE.3, CHATGPT.2 the go=1 page's destination", () => {
  it("mcp-connect-flow.CLAUDE.3 claude.ai's Add custom connector, filled in with the number's address", () => {
    expect(claudePrefillUrl(`${ORIGIN}/mcp`)).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Kaption&connectorUrl=https%3A%2F%2Fmcp.kaptionai.com%2Fmcp",
    );
    expect(goDestination("claude", ORIGIN, "+1 ••• 0123")).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Kaption&connectorUrl=https%3A%2F%2Fmcp.kaptionai.com%2Fmcp%3Faccount%3D0123",
    );
    expect(goDestination("claude", ORIGIN, null)).toBe(claudePrefillUrl(`${ORIGIN}/mcp`));
  });

  it("mcp-connect-flow.CHATGPT.2 ChatGPT's connector settings", () => {
    expect(goDestination("chatgpt", ORIGIN, "+1 ••• 0123")).toBe(CHATGPT_CONNECTORS_URL);
    expect(CHATGPT_CONNECTORS_URL).toBe("https://chatgpt.com/#settings/Connectors");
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
    const page = readFileSync(path.resolve(__dirname, "../app/connect/page.tsx"), "utf8");
    const posted = page.indexOf("window.opener?.postMessage(OPENER_MESSAGE, OPENER_ORIGIN)");
    const dropped = page.indexOf("window.opener = null");
    const left = page.indexOf("window.location.replace(goDestination(");
    expect(posted).toBeGreaterThan(0);
    expect(dropped).toBeGreaterThan(posted);
    expect(left).toBeGreaterThan(dropped);
    // SAFETY.2 — the code leaves the address bar before it is sent anywhere.
    const goFlow = page.slice(page.indexOf("function goFlow"));
    expect(goFlow.indexOf("replaceState")).toBeLessThan(goFlow.indexOf('fetch("/connect/remember"'));
    expect(goFlow).toContain("v2: true");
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
