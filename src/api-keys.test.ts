/**
 * api-mode (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — one account's API apps in its object: creation
 * rules, the access switch, token minting (assertion / secret, DPoP binding, TTL), call authorization, revocation, IP
 * binding, scopes, rate limits, audit, and app requests (approval links). Keys are made at runtime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64url } from "./api-crypto";
import {
  API_LIMITS,
  ApiAppsCore,
  CLIENT_ID_RE,
  CLIENT_SECRET_RE,
  buildRequest,
  ipAllowed,
  normalizeCidr,
  scopeFor,
  type CallInput,
  type MintInput,
} from "./api-keys";
import { isApiToolName } from "./api-tools";
import { MemoryKeyStorage } from "./test-support/fake-api-keys";
import { assertion, dpopProof, newKey, TOKEN_URL, type TestKey } from "./test-support/api-signer";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TOOL_URL = "https://mcp.kaptionai.com/api/v1/tools/get_analytics";
const IP = "203.0.113.7";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 11, 3, 12));
});
afterEach(() => vi.useRealTimers());
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function setup(access = true) {
  const storage = new MemoryKeyStorage();
  const core = new ApiAppsCore(storage);
  if (access) await core.setAccess(true);
  return { core, storage };
}

async function keyApp(core: ApiAppsCore, input: Record<string, unknown> = {}, alg: "ES256" | "EdDSA" = "ES256") {
  const key = await newKey(alg);
  const answer = await core.createApp({ name: "Dashboard", public_key: key.publicJwk, ...input }, isApiToolName);
  if (!answer.ok) throw new Error(`create failed: ${answer.code}`);
  return { key, app: answer.app, clientId: answer.app.clientId };
}

async function mintInput(clientId: string, key: TestKey, dpopKey: TestKey | null, over: Partial<MintInput> = {}): Promise<MintInput> {
  return {
    clientId,
    assertion: await assertion(key, clientId),
    secret: null,
    dpop: dpopKey ? await dpopProof(dpopKey, "POST", TOKEN_URL) : null,
    url: TOKEN_URL,
    audiences: [TOKEN_URL],
    ip: IP,
    scope: null,
    flagOn: true,
    nonces: null,
    ...over,
  };
}

async function sha(token: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return { hex: Array.from(d, (b) => b.toString(16).padStart(2, "0")).join(""), ath: b64url(d) };
}

async function callInput(token: string, dpopKey: TestKey | null, over: Partial<CallInput> = {}, proofOver: Parameters<typeof dpopProof>[3] = {}): Promise<CallInput> {
  const h = await sha(token);
  return {
    tokenHash: h.hex,
    ath: h.ath,
    scheme: dpopKey ? "DPoP" : "Bearer",
    dpop: dpopKey ? await dpopProof(dpopKey, "POST", TOOL_URL, { token, ...proofOver }) : null,
    method: "POST",
    url: TOOL_URL,
    ip: IP,
    tool: "get_analytics",
    needs: "read",
    flagOn: true,
    nonces: null,
    ...over,
  };
}

/** An app with a minted DPoP-bound token. */
async function minted(core: ApiAppsCore, input: Record<string, unknown> = {}) {
  const made = await keyApp(core, input);
  const dpopKey = await newKey();
  const answer = await core.mintToken(await mintInput(made.clientId, made.key, dpopKey));
  if (!answer.ok) throw new Error(`mint failed: ${answer.error}`);
  return { ...made, dpopKey, token: answer.accessToken, answer };
}

describe("api-mode apps", () => {
  it("api-mode.APP.6 — a client id reads kapp_<16 letters and digits>", async () => {
    const { core } = await setup();
    const { clientId } = await keyApp(core);
    expect(clientId).toMatch(CLIENT_ID_RE);
  });

  it("api-mode.APP.3 — a public-key app stores only the public JWK and its thumbprint", async () => {
    const { core, storage } = await setup();
    const { key, app } = await keyApp(core);
    const stored = JSON.stringify([...storage.data.values()]);
    expect(stored).toContain(key.publicJwk.x);
    expect(stored).not.toContain('"d"');
    expect(app.keyThumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("api-mode.APP.4 — a secret app's secret is answered once and only its SHA-256 is stored", async () => {
    const { core, storage } = await setup();
    const answer = await core.createApp({ name: "Zapier", credential: "secret" }, isApiToolName);
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.clientSecret).toMatch(CLIENT_SECRET_RE);
    const stored = JSON.stringify([...storage.data.values()]);
    expect(stored).not.toContain(answer.clientSecret!);
    expect(stored).toContain((await sha(answer.clientSecret!)).hex);
    expect(JSON.stringify(await core.listApps())).not.toContain("secretHash");
  });

  it("api-mode.APP.1 — a name of 1-60 characters", async () => {
    const { core } = await setup();
    const key = await newKey();
    expect(await core.createApp({ name: "", public_key: key.publicJwk }, isApiToolName)).toMatchObject({ ok: false, code: "invalid_name" });
    expect(await core.createApp({ name: "x".repeat(61), public_key: key.publicJwk }, isApiToolName)).toMatchObject({ ok: false, code: "invalid_name" });
  });

  it("api-mode.CREATE.3 — a pasted private key is refused (private_key_refused) and not kept", async () => {
    const { core, storage } = await setup();
    const key = await newKey();
    const priv = await crypto.subtle.exportKey("jwk", key.privateKey);
    expect(await core.createApp({ name: "x", public_key: priv }, isApiToolName)).toMatchObject({ ok: false, code: "private_key_refused" });
    expect(JSON.stringify([...storage.data.values()])).not.toContain((priv as JsonWebKey).d!);
  });

  it("api-mode.APP.7 — at most 10 active apps; a revoked one frees a place", async () => {
    const { core } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await keyApp(core)).clientId);
    const key = await newKey();
    expect(await core.createApp({ name: "11th", public_key: key.publicJwk }, isApiToolName)).toMatchObject({ ok: false, code: "too_many_apps", status: 409 });
    await core.revokeApp(ids[0]);
    expect((await core.createApp({ name: "11th", public_key: key.publicJwk }, isApiToolName)).ok).toBe(true);
  });

  it("api-mode.EXPIRY.1-2, api-mode.SESSION.1 — 30 days and 15 minutes by default; other choices accepted, junk refused", async () => {
    const { core } = await setup();
    const { app } = await keyApp(core);
    expect(app.expiresAt).toBe(Date.now() + 30 * DAY);
    expect(app.sessionMinutes).toBe(15);
    const short = await keyApp(core, { lifetime: "1h", session: "5m" });
    expect(short.app.expiresAt).toBe(Date.now() + HOUR);
    expect(short.app.sessionMinutes).toBe(5);
    const key = await newKey();
    expect(await core.createApp({ name: "x", public_key: key.publicJwk, lifetime: "2y" }, isApiToolName)).toMatchObject({ ok: false, code: "invalid_lifetime" });
    expect(await core.createApp({ name: "x", public_key: key.publicJwk, session: "30m" }, isApiToolName)).toMatchObject({ ok: false, code: "invalid_session" });
  });

  it("api-mode.EXPIRY.3-4 — never expires only when confirmed and bound to an address", async () => {
    const { core } = await setup();
    const key = await newKey();
    const base = { name: "forever", public_key: key.publicJwk, lifetime: "never" };
    expect(await core.createApp({ ...base, ips: [IP] }, isApiToolName)).toMatchObject({ ok: false, code: "never_not_confirmed" });
    expect(await core.createApp({ ...base, confirm_never: true }, isApiToolName)).toMatchObject({ ok: false, code: "never_needs_ips" });
    const ok = await core.createApp({ ...base, confirm_never: true, ips: [IP] }, isApiToolName);
    expect(ok).toMatchObject({ ok: true, app: { neverExpires: true, expiresAt: null } });
  });

  it("api-mode.SCOPES.1, api-mode.SCOPES.6 — read by default; send and manage can be approved while owner-only", async () => {
    const { core } = await setup();
    expect((await keyApp(core)).app.scopes).toEqual(["read"]);
    expect((await keyApp(core, { scopes: ["manage", "send", "read"] })).app.scopes).toEqual(["read", "send", "manage"]);
    const key = await newKey();
    expect(await core.createApp({ name: "x", public_key: key.publicJwk, scopes: ["admin"] }, isApiToolName)).toMatchObject({ ok: false, code: "invalid_scopes" });
  });

  it("api-mode.SCOPES.2 — read-only tools need read, sending tools send, other changes manage", () => {
    const ro = (t: string) => t.startsWith("get_") || t.startsWith("list_");
    expect(scopeFor("get_analytics", ro)).toBe("read");
    expect(scopeFor("send_message", ro)).toBe("send");
    expect(scopeFor("manage_scheduled_messages", ro)).toBe("send");
    expect(scopeFor("manage_labels", ro)).toBe("manage");
  });

  it("api-mode.IP.1, api-mode.IP.5 — addresses and ranges are normalized; junk and /0 are refused", async () => {
    expect(normalizeCidr("203.0.113.9/24")).toBe("203.0.113.0/24");
    expect(normalizeCidr("2001:db8::1")).toBe("2001:db8:0:0:0:0:0:1/128");
    expect(normalizeCidr("0.0.0.0/0")).toBeNull();
    expect(normalizeCidr("nope")).toBeNull();
    expect(ipAllowed("203.0.113.200", ["203.0.113.0/24"])).toBe(true);
    expect(ipAllowed("198.51.100.1", ["203.0.113.0/24"])).toBe(false);
    const { core } = await setup();
    const key = await newKey();
    expect(await core.createApp({ name: "x", public_key: key.publicJwk, ips: Array(11).fill(IP) }, isApiToolName)).toMatchObject({ code: "invalid_ips" });
  });

  it("api-mode.SWITCH.1, api-mode.LINK.8 — with API access off no app is created", async () => {
    const { core } = await setup(false);
    expect((await core.access()).on).toBe(false);
    const key = await newKey();
    expect(await core.createApp({ name: "x", public_key: key.publicJwk }, isApiToolName)).toMatchObject({ ok: false, code: "api_access_off" });
  });
});

describe("api-mode token endpoint (core)", () => {
  it("api-mode.TOKEN.6, api-mode.TOKEN.8-9 — a good assertion + DPoP proof mints an opaque DPoP token; only its hash is stored", async () => {
    const { core, storage } = await setup();
    const { token, answer } = await minted(core);
    expect(answer).toMatchObject({ ok: true, tokenType: "DPoP", expiresIn: 15 * 60, scope: "read" });
    expect(token).toMatch(/^kat_[A-Za-z0-9_-]{43}$/);
    const stored = JSON.stringify([...storage.data.entries()]);
    expect(stored).not.toContain(token);
    expect(stored).toContain((await sha(token)).hex);
  });

  it("api-mode.TOKEN.3 — an EdDSA app mints too", async () => {
    const { core } = await setup();
    const made = await keyApp(core, {}, "EdDSA");
    expect((await core.mintToken(await mintInput(made.clientId, made.key, await newKey("EdDSA")))).ok).toBe(true);
  });

  it("api-mode.TOKEN.5 — a replayed assertion is refused (invalid_client)", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    const input = await mintInput(clientId, key, await newKey());
    expect((await core.mintToken(input)).ok).toBe(true);
    const again = await core.mintToken({ ...input, dpop: await dpopProof(await newKey(), "POST", TOKEN_URL) });
    expect(again).toMatchObject({ ok: false, status: 401, error: "invalid_client" });
  });

  it("api-mode.TOKEN.11 — an unknown client id, a wrong key and a revoked app answer the same invalid_client", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    const thief = await newKey();
    const dpop = await newKey();
    const unknown = await core.mintToken(await mintInput("kapp_ZZZZZZZZZZZZZZZZ", key, dpop));
    const wrong = await core.mintToken(await mintInput(clientId, thief, dpop));
    await core.revokeApp(clientId);
    const revoked = await core.mintToken(await mintInput(clientId, key, dpop));
    for (const a of [unknown, wrong, revoked]) expect(a).toEqual({ ok: false, status: 401, error: "invalid_client", description: "Client authentication failed." });
  });

  it("api-mode.TOKEN.6 — a public-key app without a DPoP proof is refused (invalid_dpop_proof)", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    expect(await core.mintToken(await mintInput(clientId, key, null))).toMatchObject({ ok: false, status: 400, error: "invalid_dpop_proof" });
  });

  it("api-mode.TOKEN.6, api-mode.DPOP.3 — a replayed DPoP proof at the token endpoint is refused", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    const proof = await dpopProof(await newKey(), "POST", TOKEN_URL);
    expect((await core.mintToken({ ...(await mintInput(clientId, key, null)), dpop: proof })).ok).toBe(true);
    expect(await core.mintToken({ ...(await mintInput(clientId, key, null)), dpop: proof })).toMatchObject({ ok: false, error: "invalid_dpop_proof" });
  });

  it("api-mode.TOKEN.4, api-mode.TOKEN.7 — a secret app authenticates with its secret and may take a plain Bearer token, IP-bound or not", async () => {
    const { core } = await setup();
    const free = await core.createApp({ name: "no-code", credential: "secret" }, isApiToolName);
    const bound = await core.createApp({ name: "no-code bound", credential: "secret", ips: [IP] }, isApiToolName);
    if (!free.ok || !bound.ok) throw new Error("create failed");
    const base = (id: string, secret: string): MintInput => ({ clientId: id, assertion: null, secret, dpop: null, url: TOKEN_URL, audiences: [TOKEN_URL], ip: IP, scope: null, flagOn: true, nonces: null });
    // Owner 2026-12-04: no IP restriction required for secret apps (n8n, Zapier).
    expect(await core.mintToken(base(free.app.clientId, free.clientSecret!))).toMatchObject({ ok: true, tokenType: "Bearer" });
    expect(await core.mintToken(base(bound.app.clientId, bound.clientSecret!))).toMatchObject({ ok: true, tokenType: "Bearer" });
    expect(await core.mintToken(base(bound.app.clientId, bound.clientSecret!.slice(0, -1) + (bound.clientSecret!.endsWith("A") ? "B" : "A")))).toMatchObject({ ok: false, error: "invalid_client" });
    // An IP-bound secret app still refuses other addresses.
    expect(await core.mintToken({ ...base(bound.app.clientId, bound.clientSecret!), ip: "198.51.100.9" })).toMatchObject({ ok: false, error: "ip_not_allowed" });
    const withProof = await core.mintToken({ ...base(free.app.clientId, free.clientSecret!), dpop: await dpopProof(await newKey(), "POST", TOKEN_URL) });
    expect(withProof).toMatchObject({ ok: true, tokenType: "DPoP" });
  });

  it("api-mode.TOKEN.7 — a key-pair app never gets a Bearer token", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    expect(await core.mintToken(await mintInput(clientId, key, null))).toMatchObject({ ok: false, error: "invalid_dpop_proof" });
  });

  it("api-mode.SCOPES.9 — with writeOn false an app approved for send or manage can still only read", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core, { scopes: ["read", "send", "manage"] });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { writeOn: false }))).toMatchObject({ ok: true });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { writeOn: false, tool: "send_message", needs: "send" }))).toMatchObject({ ok: false, status: 403, code: "scope_not_available" });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { writeOn: false, tool: "manage_labels", needs: "manage" }))).toMatchObject({ ok: false, status: 403, code: "scope_not_available" });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { writeOn: true, tool: "send_message", needs: "send" }))).toMatchObject({ ok: true });
  });

  it("api-mode.SESSION.1 — a token lasts the session length and never past the app's expiry", async () => {
    const { core } = await setup();
    const sixty = await keyApp(core, { session: "60m" });
    expect(await core.mintToken(await mintInput(sixty.clientId, sixty.key, await newKey()))).toMatchObject({ expiresIn: 3600 });
    const hourApp = await keyApp(core, { lifetime: "1h", session: "60m" });
    advance(50 * MIN);
    expect(await core.mintToken(await mintInput(hourApp.clientId, hourApp.key, await newKey()))).toMatchObject({ ok: true, expiresIn: 600 });
    advance(11 * MIN);
    expect(await core.mintToken(await mintInput(hourApp.clientId, hourApp.key, await newKey()))).toMatchObject({ ok: false, error: "invalid_client" });
  });

  it("api-mode.TOKEN.10 — a narrower scope is granted; a wider one is refused (invalid_scope)", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core, { scopes: ["read", "send"] });
    expect(await core.mintToken(await mintInput(clientId, key, await newKey(), { scope: "read" }))).toMatchObject({ ok: true, scope: "read" });
    expect(await core.mintToken(await mintInput(clientId, key, await newKey(), { scope: "read manage" }))).toMatchObject({ ok: false, error: "invalid_scope" });
  });

  it("api-mode.SWITCH.1, api-mode.FLAG.2 — switch off or flag off refuses the token request after authentication", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    expect(await core.mintToken(await mintInput(clientId, key, await newKey(), { flagOn: false }))).toMatchObject({ status: 403, error: "api_mode_off" });
    await core.setAccess(false);
    expect(await core.mintToken(await mintInput(clientId, key, await newKey()))).toMatchObject({ status: 403, error: "api_access_off" });
  });

  it("api-mode.IP.2-3 — a bound app mints only from inside its range", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core, { ips: ["198.51.100.0/24"] });
    expect(await core.mintToken(await mintInput(clientId, key, await newKey()))).toMatchObject({ status: 403, error: "ip_not_allowed" });
    expect((await core.mintToken(await mintInput(clientId, key, await newKey(), { ip: "198.51.100.9" }))).ok).toBe(true);
  });

  it("api-mode.APP.1 — an app that works on this computer only gets no cloud token", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core, { where: "local" });
    expect(await core.mintToken(await mintInput(clientId, key, await newKey()))).toMatchObject({ error: "unauthorized_client" });
  });

  it("api-mode.TOKEN.12 — 30 tokens a minute per app, then 429 with Retry-After", async () => {
    const { core } = await setup();
    const { clientId, key } = await keyApp(core);
    for (let i = 0; i < API_LIMITS.tokensPerMinute; i++) expect((await core.mintToken(await mintInput(clientId, key, await newKey()))).ok).toBe(true);
    const over = await core.mintToken(await mintInput(clientId, key, await newKey()));
    expect(over).toMatchObject({ ok: false, status: 429, error: "rate_limited" });
    expect((over as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
  });

  it("api-mode.AUDIT.1 — token requests of a known app are audited (no assertion or token)", async () => {
    const { core } = await setup();
    const { clientId, key, token } = await minted(core);
    await core.mintToken(await mintInput(clientId, key, null));
    const log = await core.auditLog(clientId);
    expect(log.map((e) => e.outcome)).toEqual(["invalid_dpop_proof", "ok"]);
    expect(log.every((e) => e.tool === "token")).toBe(true);
    expect(JSON.stringify(log)).not.toContain(token);
  });
});

describe("api-mode call authorization (core)", () => {
  it("api-mode.DPOP.1-2 — a token and a good proof by its key pass", async () => {
    const { core } = await setup();
    const { token, dpopKey, clientId } = await minted(core);
    expect(await core.authorizeCall(await callInput(token, dpopKey))).toMatchObject({ ok: true, clientId, scopes: ["read"] });
  });

  it("api-mode.DPOP.2 — a proof by another key (jkt mismatch) is refused 401 invalid_token", async () => {
    const { core } = await setup();
    const { token } = await minted(core);
    expect(await core.authorizeCall(await callInput(token, await newKey()))).toMatchObject({ ok: false, status: 401, code: "invalid_token" });
  });

  it("api-mode.DPOP.4 — a stolen token without the DPoP key is useless (no proof / Bearer scheme)", async () => {
    const { core } = await setup();
    const { token } = await minted(core);
    expect(await core.authorizeCall(await callInput(token, null, { scheme: "DPoP" }))).toMatchObject({ status: 401, code: "invalid_dpop_proof" });
    expect(await core.authorizeCall(await callInput(token, null))).toMatchObject({ status: 401, code: "invalid_token" });
  });

  it("api-mode.DPOP.3 — a replayed call proof is refused", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    const input = await callInput(token, dpopKey);
    expect((await core.authorizeCall(input)).ok).toBe(true);
    expect(await core.authorizeCall(input)).toMatchObject({ ok: false, status: 401, code: "invalid_dpop_proof" });
  });

  it("api-mode.DPOP.1 — wrong htm, wrong htu, stale iat and a wrong ath are refused", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    const cases = [
      await callInput(token, dpopKey, {}, { payload: { htm: "GET" } }),
      await callInput(token, dpopKey, {}, { payload: { htu: "https://mcp.kaptionai.com/api/v1/tools/send_message" } }),
      await callInput(token, dpopKey, {}, { payload: { iat: Math.floor(Date.now() / 1000) - 120 } }),
      await callInput(token, dpopKey, {}, { token: "kat_other" }),
    ];
    for (const input of cases) expect(await core.authorizeCall(input)).toMatchObject({ ok: false, status: 401, code: "invalid_dpop_proof" });
  });

  it("api-mode.CALL.3, api-mode.TOKEN.13 — an expired token answers the same 401 as an unknown one", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    const unknown = await core.authorizeCall(await callInput("kat_" + "A".repeat(43), dpopKey));
    advance(16 * MIN);
    const expired = await core.authorizeCall(await callInput(token, dpopKey));
    expect(expired).toEqual(unknown);
    expect(expired).toMatchObject({ status: 401, code: "invalid_token" });
  });

  it("api-mode.REVOKE.2 — revoking an app kills its live tokens at once", async () => {
    const { core } = await setup();
    const { token, dpopKey, clientId } = await minted(core);
    expect(await core.revokeApp(clientId)).toBe(true);
    expect(await core.authorizeCall(await callInput(token, dpopKey))).toMatchObject({ status: 401, code: "invalid_token" });
    expect(await core.revokeApp(clientId)).toBe(true);
    expect((await core.listApps())[0].status).toBe("revoked");
  });

  it("api-mode.SWITCH.3 — switch off pauses every app (403 api_access_off, listed as paused); on again they work", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    await core.setAccess(false);
    expect(await core.authorizeCall(await callInput(token, dpopKey))).toMatchObject({ status: 403, code: "api_access_off" });
    expect((await core.listApps())[0].status).toBe("paused");
    await core.setAccess(true);
    expect((await core.authorizeCall(await callInput(token, dpopKey))).ok).toBe(true);
  });

  it("api-mode.FLAG.2 — a token of an account the flag dropped is refused (403 api_mode_off)", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    expect(await core.authorizeCall(await callInput(token, dpopKey, { flagOn: false }))).toMatchObject({ status: 403, code: "api_mode_off" });
  });

  it("api-mode.IP.3 — a call from outside the app's addresses is refused and audited with the address", async () => {
    const { core } = await setup();
    const made = await keyApp(core, { ips: ["198.51.100.0/24"] });
    const dpopKey = await newKey();
    const m = await core.mintToken(await mintInput(made.clientId, made.key, dpopKey, { ip: "198.51.100.5" }));
    if (!m.ok) throw new Error("mint");
    expect(await core.authorizeCall(await callInput(m.accessToken, dpopKey, { ip: "203.0.113.99" }))).toMatchObject({ status: 403, code: "ip_not_allowed" });
    expect((await core.auditLog(made.clientId))[0]).toMatchObject({ outcome: "ip_not_allowed", ip: "203.0.113.99" });
    expect((await core.authorizeCall(await callInput(m.accessToken, dpopKey, { ip: "198.51.100.77" }))).ok).toBe(true);
  });

  it("api-mode.SCOPES.3-4 — outside the token's scopes or the app's tools: 403 insufficient_scope, audited", async () => {
    const { core } = await setup();
    const { token, dpopKey, clientId } = await minted(core, { tools: ["get_analytics"] });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { tool: "send_message", needs: "send" }))).toMatchObject({ status: 403, code: "insufficient_scope" });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { tool: "list_communities", needs: "read" }))).toMatchObject({ status: 403, code: "insufficient_scope" });
    expect((await core.auditLog(clientId)).filter((e) => e.outcome === "insufficient_scope")).toHaveLength(2);
  });

  it("api-mode.LIMITS.1, api-mode.LIST.2 — 60 calls a minute per app, then 429; calls this month counted", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    for (let i = 0; i < API_LIMITS.perMinute; i++) expect((await core.authorizeCall(await callInput(token, dpopKey))).ok).toBe(true);
    expect(await core.authorizeCall(await callInput(token, dpopKey))).toMatchObject({ status: 429, code: "rate_limited" });
    const [app] = await core.listApps();
    expect(app).toMatchObject({ calls: 60, callsThisMonth: 60, lastIp: IP });
  });

  it("api-mode.STORE.3 — parallel calls are each counted and a proof is accepted once", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core);
    const same = await callInput(token, dpopKey);
    const answers = await Promise.all([core.authorizeCall(same), core.authorizeCall(same), core.authorizeCall(same)]);
    expect(answers.filter((a) => a.ok)).toHaveLength(1);
  });
});

describe("api-mode check order and expiry (core)", () => {
  it("api-mode.CALL.4 — token, proof, flag, switch, address, scope, rate: the first failing check answers", async () => {
    const { core } = await setup();
    const { token, dpopKey } = await minted(core, { ips: ["203.0.113.0/24"] });
    // bad proof + everything else wrong → the proof answers (401)
    await core.setAccess(false);
    expect(await core.authorizeCall(await callInput(token, await newKey(), { flagOn: false, ip: "198.51.100.1", tool: "send_message", needs: "send" }))).toMatchObject({ status: 401 });
    // flag off + switch off → flag
    expect(await core.authorizeCall(await callInput(token, dpopKey, { flagOn: false, ip: "198.51.100.1" }))).toMatchObject({ code: "api_mode_off" });
    // switch off + wrong address → switch
    expect(await core.authorizeCall(await callInput(token, dpopKey, { ip: "198.51.100.1" }))).toMatchObject({ code: "api_access_off" });
    await core.setAccess(true);
    // wrong address + out of scope → address
    expect(await core.authorizeCall(await callInput(token, dpopKey, { ip: "198.51.100.1", tool: "send_message", needs: "send" }))).toMatchObject({ code: "ip_not_allowed" });
    expect(await core.authorizeCall(await callInput(token, dpopKey, { tool: "send_message", needs: "send" }))).toMatchObject({ code: "insufficient_scope" });
  });

  it("api-mode.EXPIRY.5, api-mode.LIST.1 — an expired app is refused like an unknown one and listed as expired, never with a secret", async () => {
    const { core } = await setup();
    const made = await keyApp(core, { lifetime: "1h" });
    advance(HOUR);
    const answer = await core.mintToken(await mintInput(made.clientId, made.key, await newKey()));
    const unknown = await core.mintToken(await mintInput("kapp_ZZZZZZZZZZZZZZZZ", made.key, await newKey()));
    expect(answer).toEqual(unknown);
    const [listed] = await core.listApps();
    expect(listed).toMatchObject({ clientId: made.clientId, status: "expired", credential: "public_key", scopes: ["read"], sessionMinutes: 15, neverExpires: false });
    expect(Object.keys(listed)).not.toContain("secretHash");
  });

  it("api-mode.REVOKE.1 — an account cannot revoke an app it does not have", async () => {
    const { core } = await setup();
    expect(await core.revokeApp("kapp_ZZZZZZZZZZZZZZZZ")).toBe(false);
  });
});

describe("api-mode app requests (core)", () => {
  async function request(over: Record<string, unknown> = {}, bound: string | null = null) {
    const key = await newKey();
    const rec = await buildRequest({ name: "Agent dashboard", scopes: ["read", "send"], public_key: key.publicJwk, ...over }, { origin: bound ? "mcp" : "program", boundAccount: bound, isToolName: isApiToolName, now: Date.now() });
    if ("ok" in rec) throw new Error(rec.code);
    return { rec, key };
  }

  it("api-mode.LINK.1, api-mode.LINK.3 — a request has a 128-bit id, an 8-character match code and lasts 15 minutes", async () => {
    const { rec } = await request();
    expect(rec.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(rec.matchCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(rec.expiresAt - rec.createdAt).toBe(15 * MIN);
    expect(rec).toMatchObject({ lifetime: "30d", session: "15m", where: "both" });
  });

  it("api-mode.LINK.2 — a program's request needs a public key; a private key is refused", async () => {
    const r = await buildRequest({ name: "x" }, { origin: "program", boundAccount: null, isToolName: isApiToolName, now: Date.now() });
    expect(r).toMatchObject({ ok: false, code: "invalid_public_key" });
    const key = await newKey();
    const priv = await crypto.subtle.exportKey("jwk", key.privateKey);
    expect(await buildRequest({ name: "x", public_key: priv }, { origin: "program", boundAccount: null, isToolName: isApiToolName, now: Date.now() })).toMatchObject({ code: "private_key_refused" });
  });

  it("api-mode.LINK.3 — a request is approved at most once; expiry makes it expired", async () => {
    const req = new ApiAppsCore(new MemoryKeyStorage());
    const { rec } = await request();
    await req.openRequest(rec);
    const first = await req.claimRequest("acct_a");
    expect(first.ok).toBe(true);
    expect(await req.claimRequest("acct_b")).toEqual({ ok: false, code: "busy" });
    await req.settleRequest({ approved: "kapp_AAAAAAAAAAAAAAAA" });
    expect(await req.claimRequest("acct_a")).toEqual({ ok: false, code: "decided" });
    expect((await req.readRequest())!.status).toBe("approved");

    const later = new ApiAppsCore(new MemoryKeyStorage());
    await later.openRequest((await request()).rec);
    advance(15 * MIN);
    expect((await later.readRequest())!.status).toBe("expired");
    expect(await later.claimRequest("acct_a")).toEqual({ ok: false, code: "expired" });
  });

  it("api-mode.LINK.4 — a request bound to an account cannot be claimed by another", async () => {
    const req = new ApiAppsCore(new MemoryKeyStorage());
    await req.openRequest((await request({}, "acct_owner")).rec);
    expect(await req.claimRequest("acct_other")).toEqual({ ok: false, code: "not_found" });
    expect((await req.claimRequest("acct_owner")).ok).toBe(true);
  });

  it("api-mode.LINK.6, api-mode.APP.8 — approval narrows (shorter, fewer scopes, IPs, where) and never widens", async () => {
    const { core } = await setup();
    const { rec } = await request({ lifetime: "7d", session: "15m", where: "cloud" });
    expect(await core.approveRequest(rec, { lifetime: "30d" }, isApiToolName)).toMatchObject({ ok: false, code: "cannot_widen" });
    expect(await core.approveRequest(rec, { session: "60m" }, isApiToolName)).toMatchObject({ ok: false, code: "cannot_widen" });
    expect(await core.approveRequest(rec, { scopes: ["read", "manage"] }, isApiToolName)).toMatchObject({ ok: false, code: "cannot_widen" });
    expect(await core.approveRequest(rec, { where: "both" }, isApiToolName)).toMatchObject({ ok: false, code: "cannot_widen" });
    const ok = await core.approveRequest(rec, { lifetime: "24h", session: "5m", scopes: ["read"], ips: [IP] }, isApiToolName);
    expect(ok).toMatchObject({ ok: true, app: { scopes: ["read"], sessionMinutes: 5, ips: [`${IP}/32`], where: "cloud", origin: "program", keyThumbprint: rec.jkt } });
  });

  it("api-mode.LINK.6 — a request's tool list can be narrowed, not emptied or widened", async () => {
    const { core } = await setup();
    const { rec } = await request({ tools: ["get_analytics", "list_communities"] });
    expect(await core.approveRequest(rec, { tools: [] }, isApiToolName)).toMatchObject({ code: "cannot_widen" });
    expect(await core.approveRequest(rec, { tools: ["send_message"] }, isApiToolName)).toMatchObject({ code: "cannot_widen" });
    expect(await core.approveRequest(rec, { tools: ["get_analytics"] }, isApiToolName)).toMatchObject({ ok: true, app: { tools: ["get_analytics"] } });
  });

  it("api-mode.LINK.9 — a request without a public key cannot be approved here (needs_credential)", async () => {
    const { core } = await setup();
    const rec = await buildRequest({ name: "from chat" }, { origin: "mcp", boundAccount: "acct", isToolName: isApiToolName, now: Date.now() });
    if ("ok" in rec) throw new Error(rec.code);
    expect(await core.approveRequest(rec, {}, isApiToolName)).toMatchObject({ ok: false, code: "needs_credential" });
  });

  it("api-mode.LINK.8 — with API access off an approval creates nothing", async () => {
    const { core } = await setup(false);
    expect(await core.approveRequest((await request()).rec, {}, isApiToolName)).toMatchObject({ ok: false, code: "api_access_off" });
  });
});

describe("api-mode cleanup", () => {
  it("api-mode.AUDIT.2, api-mode.REVOKE.4 — old audit entries, spent tokens and apps dead for 30 days are deleted", async () => {
    const { core, storage } = await setup();
    const { clientId, token } = await minted(core);
    await core.revokeApp(clientId);
    advance(31 * DAY);
    await core.expire();
    expect(await core.listApps()).toEqual([]);
    expect(await core.auditLog()).toEqual([]);
    expect([...storage.data.keys()].some((k) => k.startsWith("tok:") || k.startsWith("jti:"))).toBe(false);
    expect((await core.access()).on).toBe(true);
    void token;
  });

  it("api-mode.LINK.3 — a request's object is emptied an hour after it was made", async () => {
    const storage = new MemoryKeyStorage();
    const req = new ApiAppsCore(storage);
    const key = await newKey();
    const rec = await buildRequest({ name: "x", public_key: key.publicJwk }, { origin: "program", boundAccount: null, isToolName: isApiToolName, now: Date.now() });
    if ("ok" in rec) throw new Error(rec.code);
    await req.openRequest(rec);
    advance(HOUR);
    await req.expire();
    expect(await req.readRequest()).toBeNull();
  });
});
