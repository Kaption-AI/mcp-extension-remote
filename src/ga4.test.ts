/**
 * mcp-connect-flow.SETUP_KPI.4-5 — the GA4 Measurement Protocol sender: off without its secret, fire-and-forget, and
 * only allowlisted params (never a phone, setup ID, attempt id, code or IP). Fictional 555 numbers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GA4_MEASUREMENT_ID, ga4Enabled, ga4Payload, opaqueUuid, sendGa4 } from "./ga4";
import { setupClientId, setupEventName, setupEventParams, type SetupStep } from "./setup-id";

const REF = "0b7e5c1a-3f2d-4c8e-9a1b-2c3d4e5f6a7b";
const SETUP_ID = "abcdefghijklmnopqrstuvwxyz234567abcdefgh";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("mcp-connect-flow.SETUP_KPI.4 the sender", () => {
  it("mcp-connect-flow.SETUP_KPI.4 is a no-op without GA4_MP_API_SECRET (unset or blank)", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const waitUntil = vi.fn();
    for (const env of [{}, { GA4_MP_API_SECRET: "" }, { GA4_MP_API_SECRET: "   " }, null, undefined]) {
      expect(ga4Enabled(env)).toBe(false);
      expect(sendGa4(env, REF, "mcp_setup_created", { via: "redirect" }, waitUntil)).toBeNull();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("mcp-connect-flow.SETUP_KPI.4 posts to /mp/collect with the measurement id, hands the send to waitUntil, with a timeout", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const waitUntil = vi.fn();
    const send = sendGa4({ GA4_MP_API_SECRET: "s3cret" }, REF, "mcp_setup_claimed", { via: "desktop" }, waitUntil);
    expect(send).not.toBeNull();
    expect(waitUntil).toHaveBeenCalledWith(send);
    await send;
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://www.google-analytics.com/mp/collect");
    expect(parsed.searchParams.get("measurement_id")).toBe(GA4_MEASUREMENT_ID);
    expect(parsed.searchParams.get("api_secret")).toBe("s3cret");
    expect(init.method).toBe("POST");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({
      client_id: REF,
      events: [{ name: "mcp_setup_claimed", params: { via: "desktop", engagement_time_msec: 1 } }],
    });
  });

  it("mcp-connect-flow.SETUP_KPI.4 never rejects: GA4 down or throwing is swallowed", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    await expect(sendGa4({ GA4_MP_API_SECRET: "s3cret" }, REF, "mcp_setup_created")).resolves.toBeUndefined();
    // A waitUntil that throws (no execution context) doesn't throw either.
    expect(() => sendGa4({ GA4_MP_API_SECRET: "s3cret" }, REF, "mcp_setup_created", {}, () => { throw new Error("no ctx"); })).not.toThrow();
  });
});

describe("mcp-connect-flow.SETUP_KPI.5 the payload carries no ID, phone or code", () => {
  it("mcp-connect-flow.SETUP_KPI.5 only allowlisted params of the right shape go out", () => {
    const payload = ga4Payload(REF, "mcp_setup_claimed", {
      via: "desktop",
      setup_ref: REF,
      lang: "pt",
      app: "claude",
      store: "mac",
      reason: "setup_taken",
      // Never sent, whatever a caller passes:
      phone: "15555550123",
      setup_id: SETUP_ID,
      attempt: "attempt-id-0123456789",
      code: "ABCD2345",
      ip: "198.51.100.7",
    });
    expect(payload?.events[0].params).toEqual({
      via: "desktop", setup_ref: REF, lang: "pt", app: "claude", store: "mac", reason: "setup_taken", engagement_time_msec: 1,
    });
    const text = JSON.stringify(payload);
    for (const secret of ["15555550123", SETUP_ID, "attempt-id-0123456789", "ABCD2345", "198.51.100.7"]) expect(text).not.toContain(secret);
  });

  it("mcp-connect-flow.SETUP_KPI.5 a value of the wrong shape is dropped (an ID or phone can't ride in an allowed param)", () => {
    const payload = ga4Payload(REF, "mcp_setup_created", {
      setup_ref: SETUP_ID,
      via: "15555550123",
      lang: "<script>",
      app: "Claude Desktop",
      store: "playstore",
      reason: "ABCD-2345",
    });
    expect(payload?.events[0].params).toEqual({ engagement_time_msec: 1 });
  });

  it("mcp-connect-flow.SETUP_KPI.5 refuses a client id that isn't a UUID and an event outside mcp_setup_*", () => {
    expect(ga4Payload("15555550123", "mcp_setup_created")).toBeNull();
    expect(ga4Payload(SETUP_ID, "mcp_setup_created")).toBeNull();
    expect(ga4Payload(REF, "purchase")).toBeNull();
  });

  it("mcp-connect-flow.SETUP_KPI.5 client_id: the website's ref, else one opaque UUID per setup ID, else random", async () => {
    expect(await setupClientId("secret", { ref: REF.toUpperCase(), setupId: SETUP_ID })).toBe(REF);
    const a = await setupClientId("secret", { setupId: SETUP_ID });
    expect(a).toMatch(UUID_V4);
    expect(await setupClientId("secret", { setupId: SETUP_ID })).toBe(a);
    expect(await opaqueUuid("other-secret", SETUP_ID)).not.toBe(a);
    expect(await setupClientId("secret", { setupId: SETUP_ID.replace("a", "b") })).not.toBe(a);
    expect(a.replace(/-/g, "")).not.toContain(SETUP_ID.slice(0, 8));
    const r1 = await setupClientId("secret", {});
    expect(r1).toMatch(UUID_V4);
    expect(await setupClientId("secret", {})).not.toBe(r1);
  });
});

describe("mcp-connect-flow.SETUP_KPI.4 each step maps to its event", () => {
  it("mcp-connect-flow.SETUP_KPI.4 mcp_setup_<step> for every [setup] step", () => {
    const steps: SetupStep[] = ["created", "signin_shown", "claim_requested", "claimed", "claim_refused", "oauth_completed"];
    expect(steps.map(setupEventName)).toEqual([
      "mcp_setup_created",
      "mcp_setup_signin_shown",
      "mcp_setup_claim_requested",
      "mcp_setup_claimed",
      "mcp_setup_claim_refused",
      "mcp_setup_oauth_completed",
    ]);
  });

  it("mcp-connect-flow.SETUP_KPI.4 the log line's detail is the via, except claim_refused's (the reason)", () => {
    const facts = { setupId: SETUP_ID, ref: REF, lang: "zh-CN", app: "ChatGPT" };
    expect(setupEventParams("created", "api", facts)).toEqual({ setup_ref: REF, lang: "zh-CN", app: "chatgpt", via: "api", reason: undefined });
    expect(setupEventParams("claim_refused", "setup_taken", facts, "extension")).toEqual({
      setup_ref: REF, lang: "zh-CN", app: "chatgpt", via: "extension", reason: "setup_taken",
    });
    expect(setupEventParams("signin_shown", null, { app: "Some Agent" })).toEqual({
      setup_ref: undefined, lang: undefined, app: "other", via: undefined, reason: undefined,
    });
  });
});
