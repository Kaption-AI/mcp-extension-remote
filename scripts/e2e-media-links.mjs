#!/usr/bin/env node
/**
 * mcp.RELAY_FILES / mcp.LARGE_MEDIA.8 — repeatable end-to-end check of the link route against the relay's real
 * /files code on `wrangler dev` (local R2 + Durable Objects; nothing leaves this machine):
 *
 *   for each size: a random file → the upload protocol the extension uses (create, 8 MiB parts each with its
 *   SHA-256, complete) → the download URL fetched with curl → SHA-256 compared byte for byte → downloads 2 and 3
 *   work, the 4th is 410. Then a short-lived server (MEDIA_LINK_TTL_S) checks that a link stops working after expiry
 *   and its object is deleted by the alarm.
 *
 *   node scripts/e2e-media-links.mjs [--sizes 21,100,500] [--keep-files] [--json out.json]
 *
 * Starts its own `wrangler dev` servers (ports 8787 and 8788, persisted in a temp folder) and stops them at the end.
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const sizesMB = arg("sizes", "21,100,500").split(",").map(Number);
const work = mkdtempSync(join(tmpdir(), "kaption-e2e-links-"));
const MiB = 1024 * 1024;

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
async function shaFile(path) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest("hex");
}

function startServer(port, ttl) {
  const args = ["dev", "-c", "dev/wrangler.files-dev.jsonc", "--port", String(port), "--ip", "127.0.0.1",
    "--persist-to", join(work, `state-${port}`), "--inspector-port", String(port + 1000), "--var", `MEDIA_LINKS_ORIGIN:http://127.0.0.1:${port}`, "--show-interactive-dev-session=false"];
  if (ttl) args.push("--var", `MEDIA_LINK_TTL_S:${ttl}`);
  // The local wrangler, in its own process group: stop() ends wrangler and its workerd children together.
  const child = spawn(join(root, "node_modules", ".bin", "wrangler"), args, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: process.env.CI ?? "" },
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  return {
    child,
    url: `http://127.0.0.1:${port}`,
    async ready() {
      for (let i = 0; i < 240; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/dev/objects`, { signal: AbortSignal.timeout(3000) });
          if (r.ok) return;
        } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`wrangler dev on ${port} did not start:\n${log.slice(-2000)}`);
    },
    log: () => log,
    stop() {
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        try { process.kill(-child.pid, signal); } catch { /* gone */ }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
}

/** The extension's upload protocol (kext largeMediaDelivery.ts uploadToRelay), file read from disk part by part. */
async function uploadFile(server, path, size, fileSha) {
  const offer = await (await fetch(`${server.url}/dev/offer?account=e2e-account`)).json();
  const auth = { Authorization: `Bearer ${offer.ticket}` };
  const created = await fetch(offer.upload_url, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ size, sha256: fileSha, filename: `e2e ${size} bytes.bin`, mimetype: "application/octet-stream" }) });
  if (created.status !== 201) throw new Error(`create ${created.status} ${await created.text()}`);
  const { upload, part_bytes } = await created.json();
  const fd = (await import("node:fs")).openSync(path, "r");
  const parts = [];
  try {
    for (let n = 1, off = 0; off < size; n++, off += part_bytes) {
      const len = Math.min(part_bytes, size - off);
      const buf = Buffer.alloc(len);
      (await import("node:fs")).readSync(fd, buf, 0, len, off);
      const res = await fetch(`${offer.upload_url}/${upload}/parts/${n}`, { method: "PUT", headers: { ...auth, "Content-Type": "application/octet-stream", "X-Part-Sha256": sha(buf) }, body: buf });
      if (!res.ok) throw new Error(`part ${n}: ${res.status} ${await res.text()}`);
      parts.push({ n, etag: (await res.json()).etag });
    }
  } finally {
    (await import("node:fs")).closeSync(fd);
  }
  const done = await fetch(`${offer.upload_url}/${upload}/complete`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ parts }) });
  if (!done.ok) throw new Error(`complete ${done.status} ${await done.text()}`);
  return { ...(await done.json()), parts: parts.length };
}

const curl = (url, out) => {
  const code = execFileSync("curl", ["-s", "-o", out, "-w", "%{http_code}", url], { encoding: "utf8" });
  return Number(code);
};

// A run never hangs CI: 15 minutes at most, whatever happens.
const deadline = setTimeout(() => {
  console.error("E2E TIMEOUT");
  process.exit(2);
}, Number(arg("timeout-s", "900")) * 1000);
deadline.unref();

const results = [];
const main = startServer(8787);
const short = startServer(8788, 8);
try {
  await Promise.all([main.ready(), short.ready()]);
  // chatgpt-files.DOWNLOAD.1 — small files (one part, and two parts) through the connector's own link code.
  for (const size of [1234, 11 * MiB]) {
    const body = randomBytes(size);
    const link = await (await fetch(`${main.url}/dev/small-link`, { method: "POST", body })).json();
    const dl = join(work, `small-${size}.bin`);
    const codes = [curl(link.download_url, dl), curl(link.download_url, "/dev/null"), curl(link.download_url, "/dev/null"), curl(link.download_url, "/dev/null")];
    const ok = codes.join() === "200,200,200,410" && (await shaFile(dl)) === sha(body) && link.sha256 === sha(body) && link.expires_in > 3590;
    console.log(JSON.stringify({ smallLink: size, codes, ok }));
    if (!ok) throw new Error(`small link of ${size} bytes failed`);
  }
  for (const mb of sizesMB) {
    const size = Math.round(mb * MiB) + 123;
    const path = join(work, `in-${mb}.bin`);
    // Random content, written in 8 MiB pieces.
    const out = (await import("node:fs")).openSync(path, "w");
    for (let off = 0; off < size; off += 8 * MiB) (await import("node:fs")).writeSync(out, randomBytes(Math.min(8 * MiB, size - off)));
    (await import("node:fs")).closeSync(out);
    const fileSha = await shaFile(path);
    const t0 = Date.now();
    const link = await uploadFile(main, path, size, fileSha);
    const uploadMs = Date.now() - t0;
    const dl = join(work, `out-${mb}.bin`);
    const t1 = Date.now();
    const status = curl(link.download_url, dl);
    const downloadMs = Date.now() - t1;
    const gotSha = status === 200 ? await shaFile(dl) : null;
    const second = curl(link.download_url, "/dev/null");
    const third = curl(link.download_url, "/dev/null");
    const fourth = curl(link.download_url, "/dev/null");
    const row = { mb, size, parts: link.parts, sha256: fileSha, downloadedSha256: gotSha, match: gotSha === fileSha, status, uploadMs, downloadMs, downloads2and3: [second, third], fourth, expires_in: link.expires_in, token: link.download_url.split("/files/")[1].length };
    results.push(row);
    console.log(JSON.stringify(row));
    rmSync(path, { force: true });
    rmSync(dl, { force: true });
  }
  // Expiry: an 8-second link stops working and its object is deleted by the alarm.
  const small = join(work, "small.bin");
  writeFileSync(small, randomBytes(3 * MiB));
  const link = await uploadFile(short, small, statSync(small).size, sha(readFileSync(small)));
  const before = curl(link.download_url, "/dev/null");
  const objectsBefore = (await (await fetch(`${short.url}/dev/objects`)).json()).objects;
  await new Promise((r) => setTimeout(r, 11_000));
  const after = curl(link.download_url, "/dev/null");
  const objectsAfter = (await (await fetch(`${short.url}/dev/objects`)).json()).objects;
  const expiry = { ttl_s: link.expires_in, before, after, objectsBefore, objectsAfter };
  console.log(JSON.stringify({ expiry }));
  const ok = results.every((r) => r.match && r.downloads2and3.every((c) => c === 200) && r.fourth === 410)
    && before === 200 && after === 410 && objectsAfter === 0;
  if (arg("json")) writeFileSync(arg("json"), JSON.stringify({ results, expiry, ok }, null, 2));
  console.log(ok ? "E2E OK" : "E2E FAILED");
  process.exitCode = ok ? 0 : 1;
} catch (err) {
  console.error(String(err?.stack || err));
  console.error("--- wrangler (8787) ---\n" + main.log().slice(-3000));
  console.error("--- wrangler (8788) ---\n" + short.log().slice(-3000));
  console.log("E2E FAILED");
  process.exitCode = 1;
} finally {
  main.stop();
  short.stop();
  if (!process.argv.includes("--keep-files")) rmSync(work, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
