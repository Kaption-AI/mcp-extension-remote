#!/usr/bin/env node
/**
 * smoke-built-pages.mjs — serves the built Cloudflare worker on this machine (wrangler dev, local storage only) and opens
 * its pages. Unit tests and the build don't run the built bundle: Next.js 16.5.3 with OpenNext 1.20.12 passed both and
 * still answered 500 on every page.
 *
 * Run after `npm run build:config` and `npm run build:worker`. Nothing is deployed. The POSTs carry an empty body, which
 * the handlers refuse before they send anything.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const START_MS = 90_000;
const REQUEST_MS = 20_000;

/** Rendered pages: 200, HTML, the expected words, and every /_next file they load. */
const PAGES = [
  ["/", "Kaption"],
  ["/connect", "Kaption"],
  ["/connect?app=chatgpt", "Kaption"],
  ["/connect?go=1&app=chatgpt&plugin=1", "Kaption"],
  ["/connect?app=other", "Kaption"],
  ["/connect?app=claude", "Kaption"],
  ["/support", "Support"],
  ["/docs/api", "Kaption API"],
  ["/ext-auth", "WhatsApp"],
];
/** Everything else the worker answers: method, path, status. */
const ANSWERS = [
  ["GET", "/icon.png", 200],
  ["GET", "/.well-known/oauth-authorization-server", 200],
  ["GET", "/.well-known/oauth-protected-resource", 200],
  ["GET", "/mcp", 401],
  ["GET", "/authorize", 400],
  ["POST", "/authorize/send-otp", 400],
  ["POST", "/authorize/verify-otp", 400],
  ["POST", "/connect/remember", 400],
  ["POST", "/ext-auth/send-otp", 400],
  ["GET", "/no-such-page", 404],
];

for (const file of ["wrangler.jsonc", ".open-next/worker.js"]) {
  if (!existsSync(file)) {
    console.error(`${file} not found. Run build:config and build:worker first.`);
    process.exit(1);
  }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const port = await freePort();
const inspector = await freePort();
const base = `http://127.0.0.1:${port}`;
const state = mkdtempSync(join(tmpdir(), "mcp-smoke-"));
let log = "";
const child = spawn(
  process.execPath,
  ["node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", state],
  { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
);
child.stdout.on("data", (chunk) => (log += chunk));
child.stderr.on("data", (chunk) => (log += chunk));
let exited = false;
child.on("exit", () => (exited = true));

const get = (path, method = "GET") =>
  fetch(base + path, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_MS),
    ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
  });

async function checkPage([path, words]) {
  const res = await get(path);
  const html = await res.text();
  const problems = [];
  if (res.status !== 200) problems.push(`status ${res.status}, expected 200`);
  if (!(res.headers.get("content-type") ?? "").includes("text/html")) problems.push("not HTML");
  if (!html.includes(words)) problems.push(`"${words}" is missing`);
  const files = [...new Set([...html.matchAll(/(?:src|href)="(\/_next\/[^"]+)"/g)].map((match) => match[1].replaceAll("&amp;", "&")))];
  if (files.length === 0) problems.push("loads no /_next files");
  const statuses = await Promise.all(files.map(async (file) => [file, (await get(file)).status]));
  for (const [file, status] of statuses) if (status !== 200) problems.push(`${file} answered ${status}`);
  return [`GET ${path}`, problems];
}

async function checkAnswer([method, path, expected]) {
  const { status } = await get(path, method);
  return [`${method} ${path}`, status === expected ? [] : [`status ${status}, expected ${expected}`]];
}

let failures = 0;
try {
  const deadline = Date.now() + START_MS;
  for (;;) {
    if (exited) throw new Error("wrangler dev stopped before it answered");
    // Any answer means it is up, a 500 too: the checks below report it.
    if (await get("/.well-known/oauth-authorization-server").then(() => true, () => false)) break;
    if (Date.now() > deadline) throw new Error(`no answer within ${START_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const results = await Promise.all([
    ...PAGES.map((page) => checkPage(page).catch((error) => [`GET ${page[0]}`, [String(error)]])),
    ...ANSWERS.map((answer) => checkAnswer(answer).catch((error) => [`${answer[0]} ${answer[1]}`, [String(error)]])),
  ]);
  for (const [name, problems] of results) {
    if (problems.length) failures++;
    console.log(problems.length ? `FAIL ${name}: ${problems.join("; ")}` : `ok   ${name}`);
  }
  // A page can answer 200 and still log a crash.
  const crashes = log.split("\n").filter((line) => /unhandled error|Uncaught|ReferenceError|TypeError/.test(line));
  if (crashes.length) {
    failures++;
    console.log(`FAIL the worker logged ${crashes.length} runtime error(s): ${[...new Set(crashes)].slice(0, 3).join(" | ")}`);
  }
  console.log(failures ? `${failures} failed` : `All ${results.length} checks passed`);
} catch (error) {
  failures++;
  console.error(`FAIL ${error.message}\n${log.slice(-3000)}`);
} finally {
  // The whole group: wrangler starts workerd as its own child.
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {}
  await Promise.race([new Promise((resolve) => (exited ? resolve() : child.once("exit", resolve))), new Promise((resolve) => setTimeout(resolve, 5000))]);
  rmSync(state, { recursive: true, force: true, maxRetries: 3 });
}
process.exit(failures ? 1 : 0);
