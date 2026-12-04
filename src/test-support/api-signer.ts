/**
 * api-mode tests — key pairs, client assertions and DPoP proofs made at runtime (no key material in the repository),
 * with every field overridable so a test can break exactly one thing.
 */
import { b64url } from "../api-crypto";

export interface TestKey {
  alg: "ES256" | "EdDSA";
  privateKey: CryptoKey;
  publicJwk: Record<string, string>;
}

export async function newKey(alg: "ES256" | "EdDSA" = "ES256"): Promise<TestKey> {
  const pair = (
    alg === "ES256"
      ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
      : await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
  ) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const publicJwk: Record<string, string> =
    alg === "ES256" ? { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! } : { kty: "OKP", crv: "Ed25519", x: jwk.x! };
  return { alg, privateKey: pair.privateKey, publicJwk };
}

const utf8 = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));

export async function signJwt(key: TestKey, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
  const input = `${b64url(utf8(header))}.${b64url(utf8(payload))}`;
  const algorithm = key.alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", hash: "SHA-256" };
  const sig = await crypto.subtle.sign(algorithm, key.privateKey, utf8(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

const nowS = () => Math.floor(Date.now() / 1000);
let counter = 0;
const freshJti = () => `jti-${Date.now()}-${++counter}-${crypto.randomUUID()}`;

export const TOKEN_URL = "https://mcp.kaptionai.com/api/v1/oauth/token";

export function assertion(
  key: TestKey,
  clientId: string,
  over: { header?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
): Promise<string> {
  const iat = nowS();
  return signJwt(
    key,
    { alg: key.alg, typ: "JWT", ...over.header },
    { iss: clientId, sub: clientId, aud: TOKEN_URL, iat, exp: iat + 60, jti: freshJti(), ...over.payload },
  );
}

export async function ath(token: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(token))));
}

export async function dpopProof(
  key: TestKey,
  method: string,
  url: string,
  over: { header?: Record<string, unknown>; payload?: Record<string, unknown>; token?: string } = {},
): Promise<string> {
  const u = new URL(url);
  return signJwt(
    key,
    { typ: "dpop+jwt", alg: key.alg, jwk: key.publicJwk, ...over.header },
    {
      htm: method,
      htu: `${u.origin}${u.pathname}`,
      iat: nowS(),
      jti: freshJti(),
      ...(over.token ? { ath: await ath(over.token) } : {}),
      ...over.payload,
    },
  );
}
