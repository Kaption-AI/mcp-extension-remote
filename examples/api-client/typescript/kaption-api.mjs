#!/usr/bin/env node
// Kaption API example client (Node 20+, no dependencies; WebCrypto only).
// Spec: Kaption-AI monorepo features/mcp/api-mode.feature.yaml (api-mode.DOCS.2-4). Docs: docs/api-mode.md.
//
//   node kaption-api.mjs init --name "Newsletter panel" --scopes read
//   node kaption-api.mjs token --name "Newsletter panel"
//   node kaption-api.mjs tools --name "Newsletter panel"
//   node kaption-api.mjs call  --name "Newsletter panel" list_communities '{"limit": 5}'
//
// Add --base-url http://127.0.0.1:7866 to use the Kaption MCP hub on this computer instead of the cloud.
//
// Safety (api-mode.DOCS.3): the private key lives only in ~/.kaption-api/<name>.jwk (mode 0600). This program never
// prints the private key or an access token, makes a fresh DPoP key in memory for every run (api-mode.DPOP.6), and mints
// a new token each run instead of storing one.

import { webcrypto as crypto } from "node:crypto";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "https://mcp.kaptionai.com";
const KEY_DIR = join(homedir(), ".kaption-api");

// ─── Building blocks (exported so they can be tested and reused) ───

export function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

const utf8 = (value) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

/** The relay (default) and the local hub name their endpoints differently; everything else is the same. */
export function endpoints(baseUrl = DEFAULT_BASE_URL) {
  const base = baseUrl.replace(/\/+$/, "");
  const host = new URL(base).hostname;
  const hub = host === "127.0.0.1" || host === "localhost";
  const prefix = hub ? "" : "/api/v1";
  return {
    token: `${base}${prefix}/oauth/token`,
    tools: `${base}${prefix}/tools`,
    tool: (name) => `${base}${prefix}/tools/${encodeURIComponent(name)}`,
    appRequests: `${base}${prefix}/app-requests`,
  };
}

/** A new ES256 (P-256) key pair as JWKs. The private JWK is written to a 0600 file by `init`, never printed. */
export async function generateAppKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateJwk: { ...privateJwk, alg: "ES256" }, publicJwk: { kty, crv, x, y } };
}

async function signJwt(header, payload, privateKey) {
  const input = `${b64url(utf8(header))}.${b64url(utf8(payload))}`;
  const algorithm = header.alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", hash: "SHA-256" };
  const signature = await crypto.subtle.sign(algorithm, privateKey, utf8(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const jti = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

/** api-mode.TOKEN.2 — a private_key_jwt client assertion (RFC 7523), valid 60 seconds. */
export async function makeClientAssertion({ privateJwk, clientId, tokenUrl, now = nowSeconds() }) {
  const alg = privateJwk.kty === "OKP" ? "EdDSA" : "ES256";
  const algorithm = alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: "P-256" };
  const key = await crypto.subtle.importKey("jwk", privateJwk, algorithm, false, ["sign"]);
  return signJwt({ alg, typ: "JWT" }, { iss: clientId, sub: clientId, aud: tokenUrl, iat: now, exp: now + 60, jti: jti() }, key);
}

/** api-mode.DPOP.6 — a fresh DPoP key for this run, in memory only (not extractable). */
export async function makeDpopKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, publicJwk: { kty, crv, x, y } };
}

/** api-mode.DPOP.1 — a DPoP proof (RFC 9449) for one request; with an access token it carries ath. */
export async function makeDpopProof({ dpopKey, method, url, accessToken, nonce, now = nowSeconds() }) {
  const u = new URL(url);
  const payload = { htm: method.toUpperCase(), htu: `${u.origin}${u.pathname}`, iat: now, jti: jti() };
  if (accessToken) payload.ath = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(accessToken))));
  if (nonce) payload.nonce = nonce;
  return signJwt({ typ: "dpop+jwt", alg: "ES256", jwk: dpopKey.publicJwk }, payload, dpopKey.privateKey);
}

/** Sends a request with a DPoP proof, retrying once when the server asks for its nonce (api-mode.DPOP.5). */
async function withDpop(dpopKey, method, url, init, accessToken) {
  let nonce;
  for (let attempt = 0; attempt < 2; attempt++) {
    const proof = await makeDpopProof({ dpopKey, method, url, accessToken, nonce });
    const res = await fetch(url, { ...init, method, headers: { ...init.headers, DPoP: proof } });
    const asked = res.headers.get("DPoP-Nonce");
    const challenge = `${res.headers.get("WWW-Authenticate") ?? ""}`;
    if (attempt === 0 && asked && (res.status === 400 || res.status === 401)) {
      const body = await res.clone().json().catch(() => ({}));
      if (body.error === "use_dpop_nonce" || body.code === "use_dpop_nonce" || challenge.includes("use_dpop_nonce")) {
        nonce = asked;
        continue;
      }
    }
    return res;
  }
  throw new Error("unreachable");
}

/** api-mode.TOKEN.1-8 — mints a DPoP-bound access token. Returns { accessToken, expiresIn, scope } (keep it in memory). */
export async function mintToken({ baseUrl, clientId, privateJwk, dpopKey, scope }) {
  const { token } = endpoints(baseUrl);
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: await makeClientAssertion({ privateJwk, clientId, tokenUrl: token }),
  });
  if (scope) form.set("scope", scope);
  const res = await withDpop(dpopKey, "POST", token, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`token request refused (${res.status} ${body.error ?? ""}): ${body.error_description ?? ""}`);
  return { accessToken: body.access_token, expiresIn: body.expires_in, scope: body.scope };
}

/** api-mode.CALL.1 — calls one tool. A 401 means: mint a new token, never retry the old one (api-mode.DOCS.3). */
export async function callTool({ baseUrl, accessToken, dpopKey, tool, args = {} }) {
  const url = endpoints(baseUrl).tool(tool);
  const res = await withDpop(dpopKey, "POST", url, {
    headers: { Authorization: `DPoP ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  }, accessToken);
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function listTools({ baseUrl, accessToken, dpopKey }) {
  const url = endpoints(baseUrl).tools;
  const res = await withDpop(dpopKey, "GET", url, { headers: { Authorization: `DPoP ${accessToken}` } }, accessToken);
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ─── Files (the private key never leaves ~/.kaption-api) ───────────

const slug = (name) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "app";
const keyPath = (name) => join(KEY_DIR, `${slug(name)}.jwk`);
const appPath = (name) => join(KEY_DIR, `${slug(name)}.json`);

async function writePrivate(path, text) {
  await mkdir(KEY_DIR, { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`${path} already exists: pick another --name (an existing key is never overwritten).`);
    throw error;
  }
  await chmod(path, 0o600);
}

async function loadApp(name) {
  const privateJwk = JSON.parse(await readFile(keyPath(name), "utf8"));
  const app = JSON.parse(await readFile(appPath(name), "utf8"));
  if (!app.client_id) throw new Error(`"${name}" is not approved yet: run init again or wait for approval.`);
  return { privateJwk, ...app };
}

// ─── Commands ──────────────────────────────────────────────────────

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? true : argv[++i];
    else rest.push(argv[i]);
  }
  return { flags, rest };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function init(flags) {
  const name = flags.name;
  if (!name || name === true) throw new Error('init needs --name "Your app"');
  const baseUrl = flags["base-url"] ?? DEFAULT_BASE_URL;
  const { privateJwk, publicJwk } = await generateAppKey();
  await writePrivate(keyPath(name), JSON.stringify(privateJwk));
  const request = {
    name,
    scopes: String(flags.scopes ?? "read").split(","),
    public_key: publicJwk,
    ...(flags.lifetime ? { lifetime: flags.lifetime } : {}),
    ...(flags.session ? { session: flags.session } : {}),
    ...(flags.where ? { where: flags.where } : {}),
  };
  const res = await fetch(endpoints(baseUrl).appRequests, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
  const asked = await res.json();
  if (!res.ok) throw new Error(`app request refused (${res.status} ${asked.code ?? ""}): ${asked.detail ?? ""}`);
  await writeFile(appPath(name), JSON.stringify({ name, base_url: baseUrl, request_id: asked.request_id, client_id: null }, null, 2), { mode: 0o600 });
  console.log(`Private key saved to ${keyPath(name)} (only you can read it).`);
  console.log(`Open this link in the browser where you use WhatsApp with Kaption, and approve:\n  ${asked.approve_url}`);
  console.log(`Check that Kaption shows this match code: ${asked.match_code}`);
  console.log("Waiting for approval (15 minutes at most)...");
  const until = Date.now() + asked.expires_in * 1000;
  while (Date.now() < until) {
    await sleep((asked.interval ?? 5) * 1000);
    const poll = await fetch(`${endpoints(baseUrl).appRequests}/${asked.request_id}`);
    const state = await poll.json().catch(() => ({}));
    if (state.status === "approved") {
      await writeFile(appPath(name), JSON.stringify({ name, base_url: baseUrl, client_id: state.client_id }, null, 2), { mode: 0o600 });
      console.log(`Approved. client_id ${state.client_id} saved to ${appPath(name)}.`);
      return;
    }
    if (state.status === "denied" || state.status === "expired" || poll.status === 404) {
      throw new Error(`The request was ${state.status ?? "not found"}. Nothing was created.`);
    }
  }
  throw new Error("The request expired before it was approved.");
}

async function main(argv) {
  const [command, ...args] = argv;
  const { flags, rest } = parseArgs(args);
  if (command === "init") return init(flags);
  if (!["token", "tools", "call"].includes(command)) {
    console.log("Usage: kaption-api.mjs init|token|tools|call --name <app> [--base-url URL] [tool] [json]");
    process.exitCode = command ? 1 : 0;
    return;
  }
  if (!flags.name || flags.name === true) throw new Error(`${command} needs --name "Your app"`);
  const app = await loadApp(flags.name);
  const baseUrl = flags["base-url"] ?? app.base_url ?? DEFAULT_BASE_URL;
  const dpopKey = await makeDpopKey();
  const minted = await mintToken({ baseUrl, clientId: app.client_id, privateJwk: app.privateJwk, dpopKey, scope: flags.scope });
  if (command === "token") {
    // Never print the token itself (api-mode.DOCS.3).
    console.log(JSON.stringify({ ok: true, expires_in: minted.expiresIn, scope: minted.scope }));
    return;
  }
  if (command === "tools") {
    const { status, body } = await listTools({ baseUrl, accessToken: minted.accessToken, dpopKey });
    console.log(JSON.stringify(status === 200 ? body.tools.map((t) => ({ name: t.name, scope: t.scope })) : body, null, 2));
    return;
  }
  const [tool, json = "{}"] = rest;
  if (!tool) throw new Error("call needs a tool name");
  const { status, body } = await callTool({ baseUrl, accessToken: minted.accessToken, dpopKey, tool, args: JSON.parse(json) });
  console.log(JSON.stringify(body, null, 2));
  if (status >= 400) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
