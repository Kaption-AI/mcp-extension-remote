/**
 * api-mode (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — the signatures API apps prove themselves with:
 * the client assertion at the token endpoint (private_key_jwt, RFC 7523) and the DPoP proof on every token request and
 * tool call (RFC 9449). Pure WebCrypto, no Workers or Node imports, so the example clients' builders are tested against
 * exactly this code (api-examples.test.ts).
 *
 * Why WebCrypto by hand and not `jose`: the surface is two algorithms (ES256, EdDSA) and two JWT shapes. A ~150-line
 * verifier with an explicit allowlist makes the security-relevant choices visible in one file (alg must match the key
 * type, no `crit`, no private members in a JWK, no header-supplied key for assertions) and needs nothing the Worker
 * does not already have. `jose` stays in the tests to forge hostile tokens (alg none, HS256).
 */

/** api-mode.TOKEN.3, api-mode.DPOP.1 — the only signature algorithms accepted. */
export const ALLOWED_ALGS = ["ES256", "EdDSA"] as const;
export type Alg = (typeof ALLOWED_ALGS)[number];

/** A public key as Kaption stores it (api-mode.APP.3): only the members the RFC 7638 thumbprint covers. */
export type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string } | { kty: "OKP"; crv: "Ed25519"; x: string };

/** api-mode.TOKEN.2 — an assertion lives at most this long (exp - iat). */
export const ASSERTION_MAX_LIFETIME_S = 300;
/** api-mode.DPOP.3 — a proof is accepted only this close to its iat. */
export const DPOP_WINDOW_S = 60;
/** Clock skew tolerated on an assertion's iat/nbf. */
const SKEW_S = 60;
/** A JWS larger than this is refused unread. */
const MAX_JWS_LENGTH = 8 * 1024;

// ─── base64url ──────────────────────────────────────────────────────

export function b64url(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of view) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strict base64url (no padding, no other characters), or null. */
export function fromB64url(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return Array.from(await sha256(data), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** api-mode.SECURITY.3 — constant-time comparison of two strings (hashes, thumbprints). */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ─── JWKs (api-mode.APP.2-3, api-mode.CREATE.3) ──────────────────────────────

export type JwkCheck = { ok: true; jwk: PublicJwk } | { ok: false; code: "private_key" | "unsupported_key"; detail: string };

/**
 * api-mode.APP.2, api-mode.CREATE.3 — an ES256 (P-256) or Ed25519 public JWK, reduced to its public members. A JWK carrying a
 * private member is refused as `private_key` (the caller says it was not kept and should be treated as exposed).
 */
export function checkPublicJwk(input: unknown): JwkCheck {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "unsupported_key", detail: "The public key must be a JWK object." };
  }
  const jwk = input as Record<string, unknown>;
  if (["d", "p", "q", "dp", "dq", "qi", "k"].some((m) => m in jwk)) {
    return { ok: false, code: "private_key", detail: "That is a private key. It was not kept; treat it as exposed and make a new pair." };
  }
  if (jwk.kty === "EC" && jwk.crv === "P-256") {
    if (jwk.alg !== undefined && jwk.alg !== "ES256") return { ok: false, code: "unsupported_key", detail: "A P-256 key must be for ES256." };
    if (fromB64url(jwk.x)?.length !== 32 || fromB64url(jwk.y)?.length !== 32) {
      return { ok: false, code: "unsupported_key", detail: "The P-256 key's x and y must be 32 bytes each." };
    }
    return { ok: true, jwk: { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string } };
  }
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") {
    if (jwk.alg !== undefined && jwk.alg !== "EdDSA" && jwk.alg !== "Ed25519") {
      return { ok: false, code: "unsupported_key", detail: "An Ed25519 key must be for EdDSA." };
    }
    if (fromB64url(jwk.x)?.length !== 32) return { ok: false, code: "unsupported_key", detail: "The Ed25519 key's x must be 32 bytes." };
    return { ok: true, jwk: { kty: "OKP", crv: "Ed25519", x: jwk.x as string } };
  }
  return { ok: false, code: "unsupported_key", detail: "Only ES256 (P-256) and Ed25519 public keys are accepted." };
}

/** api-mode.CREATE.3 — a PEM SubjectPublicKeyInfo (P-256 or Ed25519) as a public JWK; a PEM private key is refused. */
export async function pemToPublicJwk(pem: string): Promise<JwkCheck> {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem)) {
    return { ok: false, code: "private_key", detail: "That is a private key. It was not kept; treat it as exposed and make a new pair." };
  }
  const m = /-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/.exec(pem);
  const der = m ? fromB64url(m[1].replace(/\s+/g, "").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")) : null;
  if (!der) return { ok: false, code: "unsupported_key", detail: "Paste a JWK or a PEM public key (BEGIN PUBLIC KEY)." };
  for (const algorithm of [{ name: "ECDSA", namedCurve: "P-256" }, { name: "Ed25519" }] as const) {
    try {
      const key = await crypto.subtle.importKey("spki", der as BufferSource, algorithm, true, ["verify"]);
      return checkPublicJwk(await crypto.subtle.exportKey("jwk", key));
    } catch {
      // try the next key type
    }
  }
  return { ok: false, code: "unsupported_key", detail: "Only ES256 (P-256) and Ed25519 public keys are accepted." };
}

/** api-mode.APP.3, api-mode.DPOP.2 — the RFC 7638 JWK thumbprint (SHA-256, base64url). */
export async function jwkThumbprint(jwk: PublicJwk): Promise<string> {
  const canonical =
    jwk.kty === "EC"
      ? `{"crv":"${jwk.crv}","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`
      : `{"crv":"${jwk.crv}","kty":"OKP","x":"${jwk.x}"}`;
  return b64url(await sha256(canonical));
}

// ─── Compact JWS ────────────────────────────────────────────────────

export interface DecodedJws {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Uint8Array;
}

function parseJson(bytes: Uint8Array | null): Record<string, unknown> | null {
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A compact JWS's parts, unverified, or null when it is not one. */
export function decodeJws(compact: unknown): DecodedJws | null {
  if (typeof compact !== "string" || compact.length > MAX_JWS_LENGTH) return null;
  const parts = compact.split(".");
  if (parts.length !== 3) return null;
  const header = parseJson(fromB64url(parts[0]));
  const payload = parseJson(fromB64url(parts[1]));
  const signature = fromB64url(parts[2]);
  if (!header || !payload || !signature) return null;
  return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature };
}

/**
 * api-mode.TOKEN.3 — verifies a decoded JWS with this public key. Only ES256 on a P-256 key and EdDSA on an Ed25519 key;
 * "none", HS*, RS*, a mismatched alg/key pair and any `crit` header are refused.
 */
export async function verifyJws(jws: DecodedJws, jwk: PublicJwk): Promise<boolean> {
  const alg = jws.header.alg;
  if (jws.header.crit !== undefined) return false;
  try {
    const data = new TextEncoder().encode(jws.signingInput);
    if (alg === "ES256" && jwk.kty === "EC") {
      if (jws.signature.length !== 64) return false;
      const key = await crypto.subtle.importKey("jwk", { ...jwk, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, jws.signature as BufferSource, data);
    }
    if (alg === "EdDSA" && jwk.kty === "OKP") {
      if (jws.signature.length !== 64) return false;
      const key = await crypto.subtle.importKey("jwk", { ...jwk, ext: true }, { name: "Ed25519" }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "Ed25519" }, key, jws.signature as BufferSource, data);
    }
  } catch {
    return false;
  }
  return false;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isJti = (v: unknown): v is string => typeof v === "string" && v.length >= 8 && v.length <= 256;

// ─── Client assertion (RFC 7523, api-mode.TOKEN.2-5) ────────────────

export type AssertionCheck = { ok: true; jti: string; exp: number } | { ok: false; reason: string };

/** The client id an assertion names (iss), unverified: only to find the app's account before verifying. */
export function assertionIssuer(compact: unknown): string | null {
  const jws = decodeJws(compact);
  return jws && typeof jws.payload.iss === "string" ? jws.payload.iss : null;
}

/**
 * api-mode.TOKEN.2-3 — a client assertion signed by the app's key: iss = sub = client id, aud = the token endpoint's URL
 * (one of `audiences`), iat, exp at most 5 minutes after iat and still in the future, and a jti (whose single use the
 * caller enforces, TOKEN.5). `now` in seconds.
 */
export async function verifyClientAssertion(
  compact: unknown,
  opts: { clientId: string; jwk: PublicJwk; audiences: string[]; now: number },
): Promise<AssertionCheck> {
  const jws = decodeJws(compact);
  if (!jws) return { ok: false, reason: "malformed" };
  if (!ALLOWED_ALGS.includes(jws.header.alg as Alg)) return { ok: false, reason: "alg" };
  // api-mode.TOKEN.2 — the key is the app's own; a header-supplied key is never used.
  if (jws.header.jwk !== undefined || jws.header.jku !== undefined || jws.header.x5u !== undefined) return { ok: false, reason: "header_key" };
  if (!(await verifyJws(jws, opts.jwk))) return { ok: false, reason: "signature" };
  const p = jws.payload;
  if (p.iss !== opts.clientId || p.sub !== opts.clientId) return { ok: false, reason: "iss_sub" };
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.some((a) => typeof a === "string" && opts.audiences.includes(a))) return { ok: false, reason: "aud" };
  if (!isInt(p.exp) || !isInt(p.iat)) return { ok: false, reason: "times" };
  if (p.exp <= opts.now) return { ok: false, reason: "expired" };
  if (p.iat > opts.now + SKEW_S) return { ok: false, reason: "iat_future" };
  if (p.exp - p.iat > ASSERTION_MAX_LIFETIME_S) return { ok: false, reason: "too_long" };
  if (p.nbf !== undefined && (!isInt(p.nbf) || p.nbf > opts.now + SKEW_S)) return { ok: false, reason: "nbf" };
  if (!isJti(p.jti)) return { ok: false, reason: "jti" };
  return { ok: true, jti: p.jti, exp: p.exp };
}

// ─── DPoP proof (RFC 9449, api-mode.DPOP.1-3) ───────────────────────

/** api-mode.DPOP.1 — htu compares as scheme, host and path only (no query, no fragment). */
export function normalizeHtu(url: string): string | null {
  try {
    const u = new URL(url);
    // URL already lowercases the scheme and host and drops a default port; the path stays as sent.
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

export type DpopCheck =
  | { ok: true; jkt: string; jti: string; iat: number }
  | { ok: false; code: "invalid_dpop_proof" | "use_dpop_nonce"; reason: string };

/**
 * api-mode.DPOP.1-3 — a DPoP proof: typ dpop+jwt, alg ES256 or EdDSA, the public jwk it is signed with, htm, htu (no
 * query or fragment), iat within 60 s of now, a jti (single use enforced by the caller) and, on a resource request, ath
 * = base64url(SHA-256(access token)). `nonces`, when given, is the list of server nonces accepted now (DPOP.5).
 */
export async function verifyDpopProof(
  compact: unknown,
  opts: { method: string; url: string; now: number; ath?: string; nonces?: string[] | null },
): Promise<DpopCheck> {
  const bad = (reason: string): DpopCheck => ({ ok: false, code: "invalid_dpop_proof", reason });
  const jws = decodeJws(compact);
  if (!jws) return bad("malformed");
  if (jws.header.typ !== "dpop+jwt") return bad("typ");
  if (!ALLOWED_ALGS.includes(jws.header.alg as Alg)) return bad("alg");
  const key = checkPublicJwk(jws.header.jwk);
  if (!key.ok) return bad("jwk");
  if (!(await verifyJws(jws, key.jwk))) return bad("signature");
  const p = jws.payload;
  if (p.htm !== opts.method.toUpperCase()) return bad("htm");
  const htu = typeof p.htu === "string" ? normalizeHtu(p.htu) : null;
  if (!htu || htu !== normalizeHtu(opts.url)) return bad("htu");
  if (!isInt(p.iat) || Math.abs(p.iat - opts.now) > DPOP_WINDOW_S) return bad("iat");
  if (!isJti(p.jti)) return bad("jti");
  if (opts.ath !== undefined && (typeof p.ath !== "string" || !constantTimeEqual(p.ath, opts.ath))) return bad("ath");
  if (opts.ath === undefined && p.ath !== undefined) return bad("ath_unexpected");
  if (opts.nonces && (typeof p.nonce !== "string" || !opts.nonces.includes(p.nonce))) {
    return { ok: false, code: "use_dpop_nonce", reason: "nonce" };
  }
  return { ok: true, jkt: await jwkThumbprint(key.jwk), jti: p.jti, iat: p.iat };
}
