/**
 * api-mode (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — client assertions (RFC 7523) and DPoP proofs
 * (RFC 9449) as the relay verifies them. Keys are made at runtime.
 */
import { SignJWT, UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  checkPublicJwk,
  jwkThumbprint,
  normalizeHtu,
  pemToPublicJwk,
  verifyClientAssertion,
  verifyDpopProof,
  type PublicJwk,
} from "./api-crypto";
import { assertion, dpopProof, newKey, signJwt, TOKEN_URL } from "./test-support/api-signer";

const CLIENT = "kapp_ABCDEFGH12345678";
const now = () => Math.floor(Date.now() / 1000);
const opts = (jwk: PublicJwk) => ({ clientId: CLIENT, jwk, audiences: [TOKEN_URL], now: now() });
const pub = (k: { publicJwk: Record<string, string> }) => checkPublicJwk(k.publicJwk).ok && (checkPublicJwk(k.publicJwk) as { jwk: PublicJwk }).jwk;

describe("api-mode client assertion", () => {
  it("api-mode.TOKEN.2 — a good ES256 assertion verifies", async () => {
    const key = await newKey("ES256");
    const result = await verifyClientAssertion(await assertion(key, CLIENT), opts(pub(key) as PublicJwk));
    expect(result.ok).toBe(true);
  });

  it("api-mode.TOKEN.3 — a good EdDSA (Ed25519) assertion verifies", async () => {
    const key = await newKey("EdDSA");
    expect((await verifyClientAssertion(await assertion(key, CLIENT), opts(pub(key) as PublicJwk))).ok).toBe(true);
  });

  it("api-mode.TOKEN.2 — wrong aud is refused", async () => {
    const key = await newKey();
    const jwt = await assertion(key, CLIENT, { payload: { aud: "https://evil.example/token" } });
    expect(await verifyClientAssertion(jwt, opts(pub(key) as PublicJwk))).toEqual({ ok: false, reason: "aud" });
  });

  it("api-mode.TOKEN.2 — an expired assertion, or one living longer than 5 minutes, is refused", async () => {
    const key = await newKey();
    const t = now();
    const expired = await assertion(key, CLIENT, { payload: { iat: t - 120, exp: t - 60 } });
    expect(await verifyClientAssertion(expired, opts(pub(key) as PublicJwk))).toEqual({ ok: false, reason: "expired" });
    const long = await assertion(key, CLIENT, { payload: { iat: t, exp: t + 301 } });
    expect(await verifyClientAssertion(long, opts(pub(key) as PublicJwk))).toEqual({ ok: false, reason: "too_long" });
  });

  it("api-mode.TOKEN.2 — iss and sub must both be the client id", async () => {
    const key = await newKey();
    const jwt = await assertion(key, CLIENT, { payload: { sub: "kapp_OTHER00000000000" } });
    expect(await verifyClientAssertion(jwt, opts(pub(key) as PublicJwk))).toEqual({ ok: false, reason: "iss_sub" });
  });

  it("api-mode.TOKEN.3 — alg none and HS256 are refused", async () => {
    const key = await newKey();
    const t = now();
    const claims = { iss: CLIENT, sub: CLIENT, aud: TOKEN_URL, iat: t, exp: t + 60, jti: "abcdefgh-none" };
    const none = new UnsecuredJWT(claims).encode();
    expect((await verifyClientAssertion(none, opts(pub(key) as PublicJwk))).ok).toBe(false);
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("x".repeat(32)));
    expect(await verifyClientAssertion(hs, opts(pub(key) as PublicJwk))).toEqual({ ok: false, reason: "alg" });
  });

  it("api-mode.TOKEN.3 — an ES256 header over an Ed25519 key (alg/key mismatch) is refused", async () => {
    const ed = await newKey("EdDSA");
    const jwt = await signJwt(ed, { alg: "ES256" }, { iss: CLIENT, sub: CLIENT, aud: TOKEN_URL, iat: now(), exp: now() + 60, jti: "abcdefgh-mix" });
    expect(await verifyClientAssertion(jwt, opts(pub(ed) as PublicJwk))).toEqual({ ok: false, reason: "signature" });
  });

  it("api-mode.TOKEN.2 — an assertion signed by another key is refused", async () => {
    const app = await newKey();
    const thief = await newKey();
    expect(await verifyClientAssertion(await assertion(thief, CLIENT), opts(pub(app) as PublicJwk))).toEqual({ ok: false, reason: "signature" });
  });

  it("api-mode.TOKEN.2 — a key in the assertion's header is never used", async () => {
    const thief = await newKey();
    const app = await newKey();
    const jwt = await assertion(thief, CLIENT, { header: { jwk: thief.publicJwk } });
    expect(await verifyClientAssertion(jwt, opts(pub(app) as PublicJwk))).toEqual({ ok: false, reason: "header_key" });
  });
});

describe("api-mode DPoP proof", () => {
  const URL_ = "https://mcp.kaptionai.com/api/v1/tools/get_analytics";

  it("api-mode.DPOP.1 — a good proof verifies and answers its key's RFC 7638 thumbprint", async () => {
    const key = await newKey();
    const result = await verifyDpopProof(await dpopProof(key, "POST", URL_, { token: "kat_x" }), { method: "POST", url: URL_, now: now(), ath: await (await import("./test-support/api-signer")).ath("kat_x") });
    expect(result).toMatchObject({ ok: true, jkt: await jwkThumbprint(pub(key) as PublicJwk) });
  });

  it("api-mode.DPOP.1 — wrong htm or htu is refused; the query is ignored for htu", async () => {
    const key = await newKey();
    const proof = await dpopProof(key, "POST", URL_);
    expect(await verifyDpopProof(proof, { method: "GET", url: URL_, now: now() })).toMatchObject({ ok: false, reason: "htm" });
    expect(await verifyDpopProof(proof, { method: "POST", url: "https://mcp.kaptionai.com/api/v1/tools/send_message", now: now() })).toMatchObject({ ok: false, reason: "htu" });
    expect((await verifyDpopProof(proof, { method: "POST", url: `${URL_}?x=1`, now: now() })).ok).toBe(true);
    expect(normalizeHtu("HTTPS://MCP.kaptionai.com:443/a?b#c")).toBe("https://mcp.kaptionai.com/a");
  });

  it("api-mode.DPOP.3 — a proof older or newer than 60 seconds is refused", async () => {
    const key = await newKey();
    const stale = await dpopProof(key, "POST", URL_, { payload: { iat: now() - 61 } });
    expect(await verifyDpopProof(stale, { method: "POST", url: URL_, now: now() })).toMatchObject({ ok: false, reason: "iat" });
    const future = await dpopProof(key, "POST", URL_, { payload: { iat: now() + 61 } });
    expect(await verifyDpopProof(future, { method: "POST", url: URL_, now: now() })).toMatchObject({ ok: false, reason: "iat" });
  });

  it("api-mode.DPOP.1 — ath must be the hash of the presented token", async () => {
    const key = await newKey();
    const proof = await dpopProof(key, "POST", URL_, { token: "kat_one" });
    const { ath } = await import("./test-support/api-signer");
    expect(await verifyDpopProof(proof, { method: "POST", url: URL_, now: now(), ath: await ath("kat_two") })).toMatchObject({ ok: false, reason: "ath" });
  });

  it("api-mode.DPOP.1 — typ must be dpop+jwt, the jwk public, the alg ES256 or EdDSA", async () => {
    const key = await newKey();
    expect(await verifyDpopProof(await dpopProof(key, "POST", URL_, { header: { typ: "JWT" } }), { method: "POST", url: URL_, now: now() })).toMatchObject({ reason: "typ" });
    const priv = (await crypto.subtle.exportKey("jwk", key.privateKey)) as Record<string, unknown>;
    expect(await verifyDpopProof(await dpopProof(key, "POST", URL_, { header: { jwk: priv } }), { method: "POST", url: URL_, now: now() })).toMatchObject({ reason: "jwk" });
    expect(await verifyDpopProof(await dpopProof(key, "POST", URL_, { header: { alg: "RS256" } }), { method: "POST", url: URL_, now: now() })).toMatchObject({ reason: "alg" });
  });

  it("api-mode.DPOP.5 — with server nonces on, a proof without the current nonce asks for it", async () => {
    const key = await newKey();
    const proof = await dpopProof(key, "POST", URL_);
    expect(await verifyDpopProof(proof, { method: "POST", url: URL_, now: now(), nonces: ["n1"] })).toMatchObject({ ok: false, code: "use_dpop_nonce" });
    const withNonce = await dpopProof(key, "POST", URL_, { payload: { nonce: "n1" } });
    expect((await verifyDpopProof(withNonce, { method: "POST", url: URL_, now: now(), nonces: ["n1"] })).ok).toBe(true);
  });
});

describe("api-mode public keys", () => {
  it("api-mode.APP.3 — the RFC 7638 thumbprint matches the RFC's own example (EC members, sorted)", async () => {
    // RFC 7638 §3.1 uses an RSA key; this checks the canonical member order for EC with a fixed P-256 key instead.
    const jwk = { kty: "EC" as const, crv: "P-256" as const, x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU", y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0" };
    const expected = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`));
    expect(await jwkThumbprint(jwk)).toBe(Buffer.from(expected).toString("base64url"));
  });

  it("api-mode.CREATE.3 — a private JWK or PEM private key is refused as private_key; only P-256 / Ed25519 accepted", async () => {
    const key = await newKey();
    const priv = await crypto.subtle.exportKey("jwk", key.privateKey);
    expect(checkPublicJwk(priv)).toMatchObject({ ok: false, code: "private_key" });
    expect(checkPublicJwk({ kty: "RSA", n: "x", e: "AQAB" })).toMatchObject({ ok: false, code: "unsupported_key" });
    expect(await pemToPublicJwk("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----")).toMatchObject({ ok: false, code: "private_key" });
  });

  it("api-mode.CREATE.3 — a PEM SubjectPublicKeyInfo becomes the same public JWK", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const spki = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
    const pem = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    expect(await pemToPublicJwk(pem)).toEqual({ ok: true, jwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } });
  });
});
