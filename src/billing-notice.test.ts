/** mcp-billing-notice (Kaption-AI monorepo: features/mcp/mcp-billing-notice.feature.yaml) — the notice's words and shape. */
import { describe, expect, it } from "vitest";
import { NOTICE_INSTRUCTION, NOTICE_LANGS, creditsNoticeText, noticeLang, noticeResult, resetDay, safeNoticeUrl } from "./billing-notice";

describe("mcp-billing-notice", () => {
  it("mcp-billing-notice.SHAPE.1, SHAPE.3-4 a normal result: the instruction, then the message; kaption_notice beside it", () => {
    const r = noticeResult("Pay here: https://kaptionai.com/x", "payment", "https://kaptionai.com/x");
    expect(r).not.toHaveProperty("isError");
    expect(r.content[0].text).toBe(`${NOTICE_INSTRUCTION}\n\nPay here: https://kaptionai.com/x`);
    expect(NOTICE_INSTRUCTION).toMatch(/Show the message below to the user/);
    expect(NOTICE_INSTRUCTION).toMatch(/Do not retry/);
    expect(r.structuredContent).toEqual({ result: { kaption_notice: { reason: "payment", message: "Pay here: https://kaptionai.com/x", url: "https://kaptionai.com/x" } } });
  });

  it("mcp-billing-notice.CREDITS.1 the English words: how many, the reset day, the upgrade link", () => {
    expect(creditsNoticeText({ limit: 1000, period: "month", resetsAt: "2027-01-01T00:00:00.000Z", lang: "en", url: "https://kaptionai.com/pay/mcp/t/" }))
      .toBe("You've used your 1,000 Claude and ChatGPT credits this month; they reset on January 1. Upgrade: https://kaptionai.com/pay/mcp/t/");
    expect(creditsNoticeText({ limit: 100, period: "month", resetsAt: null, lang: "en", url: null }))
      .toBe("You've used your 100 Claude and ChatGPT credits this month; they reset on the 1st. Upgrade: https://kaptionai.com/pricing");
  });

  it("mcp-billing-notice.CREDITS.2 every app locale has month and week words with the number, day and link", () => {
    expect(NOTICE_LANGS).toHaveLength(15);
    for (const lang of NOTICE_LANGS) {
      for (const period of ["month", "week"] as const) {
        const t = creditsNoticeText({ limit: 100, period, resetsAt: "2027-01-01T00:00:00.000Z", lang, url: "https://kaptionai.com/u/" });
        expect(t).toContain("https://kaptionai.com/u/");
        expect(t).toMatch(/100|١٠٠/);
        expect(t).toContain("Claude");
        expect(t).not.toMatch(/\{n\}|\{date\}|\{url\}/);
      }
    }
    expect(creditsNoticeText({ limit: 100, period: "month", resetsAt: "2027-01-01T00:00:00.000Z", lang: "es", url: "u" })).toContain("1 de enero");
  });

  it("mcp-billing-notice.REASON.6 locale names from the account", () => {
    expect(noticeLang("pt-BR")).toBe("pt");
    expect(noticeLang("zh-HK")).toBe("zh_TW");
    expect(noticeLang("zh_CN")).toBe("zh_CN");
    expect(noticeLang("iw")).toBe("he");
    expect(noticeLang("xx")).toBeNull();
    expect(resetDay("not a date", "en")).toBeNull();
  });

  it("only our own and Stripe's hosted invoice links pass", () => {
    expect(safeNoticeUrl("https://kaptionai.com/pay/mcp/a/")).toBe("https://kaptionai.com/pay/mcp/a/");
    expect(safeNoticeUrl("https://invoice.stripe.com/i/acct/x")).toBe("https://invoice.stripe.com/i/acct/x");
    expect(safeNoticeUrl("http://kaptionai.com/x")).toBeNull();
    expect(safeNoticeUrl("https://kaptionai.com.evil.example/x")).toBeNull();
    expect(safeNoticeUrl(7)).toBeNull();
  });
});
