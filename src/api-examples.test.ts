/**
 * api-mode.DOCS.2, api-mode.DOCS.4, api-mode.DPOP.6 (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — the example clients'
 * assertion and DPoP builders against the relay's own verifier, with no network: what the examples sign is what the
 * relay accepts. The Python client is checked too when KAPTION_API_PYTHON names a Python with `cryptography`.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiAppsCore } from "./api-keys";
import { isApiToolName } from "./api-tools";
import { MemoryKeyStorage } from "./test-support/fake-api-keys";
import * as exampleModule from "../examples/api-client/typescript/kaption-api.mjs";

// A plain .mjs example (no type declarations): used as the developer would, untyped.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const example: any = exampleModule;

const BASE = "https://mcp.kaptionai.com";
const IP = "203.0.113.7";

async function hashes(token: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return { hex: Array.from(d, (b) => b.toString(16).padStart(2, "0")).join(""), ath: Buffer.from(d).toString("base64url") };
}

async function appWith(publicJwk: unknown) {
  const core = new ApiAppsCore(new MemoryKeyStorage());
  await core.setAccess(true);
  const created = await core.createApp({ name: "Example", public_key: publicJwk }, isApiToolName);
  if (!created.ok) throw new Error(created.code);
  return { core, clientId: created.app.clientId };
}

describe("api-mode example clients interoperate with the relay", () => {
  it("api-mode.DOCS.2 — the TypeScript example's endpoints point at the relay by default and the hub by base URL (DOCS.4)", () => {
    expect(example.endpoints().token).toBe(`${BASE}/api/v1/oauth/token`);
    expect(example.endpoints().tool("get_analytics")).toBe(`${BASE}/api/v1/tools/get_analytics`);
    expect(example.endpoints("http://127.0.0.1:7866").token).toBe("http://127.0.0.1:7866/oauth/token");
    expect(example.endpoints("http://127.0.0.1:7866").tool("x")).toBe("http://127.0.0.1:7866/tools/x");
  });

  it("api-mode.DOCS.2, api-mode.TOKEN.2, api-mode.DPOP.1 — the TypeScript example's assertion and DPoP proofs mint a token and pass a call", async () => {
    const { privateJwk, publicJwk } = await example.generateAppKey();
    expect(publicJwk).not.toHaveProperty("d");
    const { core, clientId } = await appWith(publicJwk);
    const urls = example.endpoints(BASE);
    // api-mode.DPOP.6 — the DPoP key is made in memory and cannot be exported.
    const dpopKey = await example.makeDpopKey();
    expect(dpopKey.privateKey.extractable).toBe(false);
    const minted = await core.mintToken({
      clientId,
      assertion: await example.makeClientAssertion({ privateJwk, clientId, tokenUrl: urls.token }),
      secret: null,
      dpop: await example.makeDpopProof({ dpopKey, method: "POST", url: urls.token }),
      url: urls.token,
      audiences: [urls.token],
      ip: IP,
      scope: null,
      flagOn: true,
      nonces: null,
    });
    expect(minted).toMatchObject({ ok: true, tokenType: "DPoP" });
    if (!minted.ok) return;
    const h = await hashes(minted.accessToken);
    const callUrl = urls.tool("get_analytics");
    const answer = await core.authorizeCall({
      tokenHash: h.hex,
      ath: h.ath,
      scheme: "DPoP",
      dpop: await example.makeDpopProof({ dpopKey, method: "POST", url: callUrl, accessToken: minted.accessToken }),
      method: "POST",
      url: callUrl,
      ip: IP,
      tool: "get_analytics",
      needs: "read",
      flagOn: true,
      nonces: null,
    });
    expect(answer).toMatchObject({ ok: true, clientId });
  });

  const python = process.env.KAPTION_API_PYTHON;
  it.skipIf(!python)("api-mode.DOCS.2, api-mode.TOKEN.2, api-mode.DPOP.1 — the Python example's assertion and DPoP proofs mint a token and pass a call", async () => {
    const dir = resolve(__dirname, "../examples/api-client/python");
    const run = (code: string, input: unknown) =>
      JSON.parse(execFileSync(python!, ["-I", "-B", "-c", `import sys, json; sys.path.insert(0, ${JSON.stringify(dir)}); import kaption_api as k\n${code}`], { input: JSON.stringify(input) }).toString());
    const { privateJwk, publicJwk } = await example.generateAppKey();
    const { core, clientId } = await appWith(publicJwk);
    const urls = example.endpoints(BASE);
    // Phase 1: the app key signs the assertion; a fresh DPoP key signs the token request (kept for phase 2 only here).
    const first = run(
      `a = json.load(sys.stdin)
key = k.key_from_jwk(a["jwk"]); dpop = k.make_dpop_key()
print(json.dumps({"assertion": k.make_client_assertion(key, a["client_id"], a["token_url"]), "proof": k.make_dpop_proof(dpop, "POST", a["token_url"]), "dpop": k.private_jwk(dpop)}))`,
      { jwk: privateJwk, client_id: clientId, token_url: urls.token },
    );
    const minted = await core.mintToken({ clientId, assertion: first.assertion, secret: null, dpop: first.proof, url: urls.token, audiences: [urls.token], ip: IP, scope: null, flagOn: true, nonces: null });
    expect(minted).toMatchObject({ ok: true, tokenType: "DPoP" });
    if (!minted.ok) return;
    const callUrl = urls.tool("get_analytics");
    const second = run(
      `a = json.load(sys.stdin)
print(json.dumps({"proof": k.make_dpop_proof(k.key_from_jwk(a["dpop"]), "POST", a["url"], a["token"])}))`,
      { dpop: first.dpop, url: callUrl, token: minted.accessToken },
    );
    const h = await hashes(minted.accessToken);
    const answer = await core.authorizeCall({ tokenHash: h.hex, ath: h.ath, scheme: "DPoP", dpop: second.proof, method: "POST", url: callUrl, ip: IP, tool: "get_analytics", needs: "read", flagOn: true, nonces: null });
    expect(answer).toMatchObject({ ok: true, clientId });
  });
});
