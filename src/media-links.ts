/**
 * mcp.RELAY_FILES (Kaption-AI monorepo kext/features/mcp/mcp.feature.yaml) — the cloud relay's side of
 * download_media's link route (mcp.LARGE_MEDIA.8): the extension uploads a large file (already decrypted by WhatsApp
 * on the person's computer) to the private R2 bucket in parts, and the relay answers a private, expiring link.
 *
 *   POST   /files/uploads                     {size, sha256, filename, mimetype} → 201 {upload, part_bytes, parts}
 *   PUT    /files/uploads/:upload/parts/:n    raw bytes, X-Part-Sha256           → {etag}
 *   POST   /files/uploads/:upload/complete    {parts: [{n, etag}]}               → {download_url, expires_in}
 *   DELETE /files/uploads/:upload                                                → 204
 *   GET    /files/:token                      the file (Content-Disposition: attachment), at most 3 times, 1 hour
 *
 * The upload endpoints take only the call's ticket (RELAY_FILES.2). Nothing about a file — name, contents,
 * mimetype — is logged (RELAY_FILES.9).
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";

const MiB = 1024 * 1024;
export const PART_BYTES = 8 * MiB;
/** mcp.LARGE_MEDIA.3 — WhatsApp's own document limit. */
export const MAX_BYTES = 2 * 1024 * MiB;
/** mcp.RELAY_FILES.5 */
export const LINK_TTL_S = 3600;
export const MAX_DOWNLOADS = 3;
/** mcp.RELAY_FILES.2 */
export const TICKET_TTL_MS = 15 * 60_000;
/** An upload not completed within this is aborted. */
export const UPLOAD_TTL_MS = 60 * 60_000;
/** mcp.RELAY_FILES.7 */
export const LINKS_PER_HOUR = 30;
export const LINKS_PER_DAY = 200;
export const DEFAULT_ORIGIN = "https://mcp.kaptionai.com";
/**
 * mcp.RELAY_FILES.1 — where the extension uploads: the relay's extension host. Every client's egress allowlist has
 * mcp-ext.kaptionai.com (the Rust core's HTTP port and the desktop guard list exact hosts, and mcp.kaptionai.com is
 * not on them), so uploads offered on mcp.kaptionai.com were refused before leaving the client.
 */
export const DEFAULT_UPLOAD_ORIGIN = "https://mcp-ext.kaptionai.com";
/** mcp.RELAY_FILES.5 — every object lives under this prefix (the bucket's lifecycle rule targets it). */
export const OBJECT_PREFIX = "links/";

const enc = new TextEncoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): Uint8Array | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** mcp.RELAY_FILES.2 — a 15-minute upload credential for one account (no phone in it). */
export async function mintTicket(secret: string, accountRef: string, now = Date.now()): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify({ a: accountRef, exp: now + TICKET_TTL_MS, n: randomToken(9) })));
  return `${payload}.${b64url(await hmac(secret, `files-ticket-v1.${payload}`))}`;
}

/** mcp.RELAY_FILES.2 — the account a ticket was made for, or null (bad signature, expired, malformed). */
export async function verifyTicket(secret: string, ticket: string | null | undefined, now = Date.now()): Promise<string | null> {
  if (!ticket || ticket.length > 2048) return null;
  const [payload, sig, extra] = ticket.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const given = fromB64url(sig);
  if (!given || !equalBytes(given, await hmac(secret, `files-ticket-v1.${payload}`))) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload) ?? new Uint8Array()));
    if (typeof data?.a !== "string" || !data.a || typeof data.exp !== "number" || data.exp < now) return null;
    return data.a;
  } catch {
    return null;
  }
}

export function filesOn(env: Pick<Env, "FILES" | "MEDIA_FILES" | "MEDIA_LINKS" | "EPHEMERAL_STATE_SECRET">): boolean {
  return !!env.FILES && !!env.MEDIA_FILES && !!env.EPHEMERAL_STATE_SECRET && env.MEDIA_LINKS !== "off";
}

/** mcp.RELAY_FILES.5 — how long a link works: 1 hour, or less where MEDIA_LINK_TTL_S says so (tests). */
export function linkTtl(env: Pick<Env, "MEDIA_LINK_TTL_S">): number {
  const n = Number(env.MEDIA_LINK_TTL_S);
  return Number.isFinite(n) && n >= 5 && n < LINK_TTL_S ? Math.floor(n) : LINK_TTL_S;
}

export function linksOrigin(env: Pick<Env, "MEDIA_LINKS_ORIGIN">): string {
  return (env.MEDIA_LINKS_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "");
}

/** mcp.RELAY_FILES.1 — MEDIA_UPLOAD_ORIGIN, else the links origin when one is set (local runs), else mcp-ext. */
export function uploadOrigin(env: Pick<Env, "MEDIA_LINKS_ORIGIN" | "MEDIA_UPLOAD_ORIGIN">): string {
  return (env.MEDIA_UPLOAD_ORIGIN || env.MEDIA_LINKS_ORIGIN || DEFAULT_UPLOAD_ORIGIN).replace(/\/+$/, "");
}

/** mcp.RELAY_FILES.1 — what a download_media call offers the bridge (null: links off or not configured). */
export async function mediaLinksOffer(
  env: Pick<Env, "FILES" | "MEDIA_FILES" | "MEDIA_LINKS" | "MEDIA_LINKS_ORIGIN" | "MEDIA_UPLOAD_ORIGIN" | "MEDIA_LINK_TTL_S" | "EPHEMERAL_STATE_SECRET">,
  accountRef: string | null,
  now = Date.now(),
): Promise<Record<string, unknown> | null> {
  if (!accountRef || !filesOn(env)) return null;
  return {
    v: 1,
    upload_url: `${uploadOrigin(env)}/files/uploads`,
    ticket: await mintTicket(env.EPHEMERAL_STATE_SECRET, accountRef, now),
    part_bytes: PART_BYTES,
    max_bytes: MAX_BYTES,
    expires_in: linkTtl(env),
  };
}

/** mcp.RELAY_FILES.6 — `attachment` with an ASCII fallback and the UTF-8 name (RFC 6266 / 5987). */
export function contentDisposition(filename: string | null | undefined): string {
  const name = (filename ?? "").replace(/[\u0000-\u001f\u007f\\/"]/g, "_").trim().slice(0, 200) || "download";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

// ─── the state, testable without the runtime ─────────────────────────────────

export interface FilesStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

export interface FilesBucket {
  createMultipartUpload(key: string, options?: { httpMetadata?: Record<string, string> }): Promise<{ uploadId: string; key: string }>;
  resumeMultipartUpload(key: string, uploadId: string): {
    uploadPart(n: number, value: ArrayBuffer | Uint8Array): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<{ size: number }>;
    abort(): Promise<void>;
  };
  delete(key: string): Promise<void>;
}

export interface UploadRecord {
  key: string;
  uploadId: string;
  size: number;
  sha256: string;
  filename: string | null;
  mimetype: string;
  parts: number;
  createdAt: number;
}

export interface LinkMeta {
  key: string;
  filename: string | null;
  mimetype: string;
  size: number;
  expiresAt: number;
  left: number;
}

export type CreateAnswer =
  | { ok: true; upload: string; part_bytes: number; parts: number }
  | { ok: false; status: 400 | 429; code: string; detail: string };

/** mcp.RELAY_FILES.3, 7 — one account's uploads and its link-creation window. */
export class AccountFiles {
  constructor(private readonly storage: FilesStorage, private readonly bucket: FilesBucket) {}

  async create(input: { size: unknown; sha256: unknown; filename: unknown; mimetype: unknown }, now = Date.now()): Promise<CreateAnswer> {
    const { size, sha256, filename, mimetype } = input;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) {
      return { ok: false, status: 400, code: "bad_size", detail: `size must be 1..${MAX_BYTES} bytes` };
    }
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
      return { ok: false, status: 400, code: "bad_sha256", detail: "sha256 must be 64 hex characters" };
    }
    // mcp.RELAY_FILES.7 — the account's sliding hour and day.
    const created = ((await this.storage.get<number[]>("created")) ?? []).filter((t) => now - t < 86_400_000);
    if (created.filter((t) => now - t < 3_600_000).length >= LINKS_PER_HOUR || created.length >= LINKS_PER_DAY) {
      return { ok: false, status: 429, code: "rate_limited", detail: "Too many download links for this account. Try again later." };
    }
    created.push(now);
    await this.storage.put("created", created);
    const key = `${OBJECT_PREFIX}${randomToken(24)}`;
    const mime = typeof mimetype === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(mimetype) && mimetype.length <= 200 ? mimetype : "application/octet-stream";
    const name = typeof filename === "string" && filename.trim() ? filename.slice(0, 512) : null;
    const multipart = await this.bucket.createMultipartUpload(key, { httpMetadata: { contentType: mime } });
    const upload = randomToken(24);
    const record: UploadRecord = {
      key, uploadId: multipart.uploadId, size, sha256, filename: name, mimetype: mime,
      parts: Math.ceil(size / PART_BYTES), createdAt: now,
    };
    await this.storage.put(`up:${upload}`, record);
    await this.ensureAlarm(now + UPLOAD_TTL_MS);
    return { ok: true, upload, part_bytes: PART_BYTES, parts: record.parts };
  }

  /** The upload a part belongs to and the exact length part `n` must have; null: unknown upload or part. */
  async partTarget(upload: string, n: number): Promise<{ record: UploadRecord; length: number } | null> {
    const record = await this.storage.get<UploadRecord>(`up:${upload}`);
    if (!record || !Number.isSafeInteger(n) || n < 1 || n > record.parts) return null;
    const length = n < record.parts ? PART_BYTES : record.size - (record.parts - 1) * PART_BYTES;
    return { record, length };
  }

  /** mcp.RELAY_FILES.3-4 — completes the multipart upload (total size checked) and makes the link token. */
  async complete(upload: string, parts: unknown, now = Date.now(), ttlS = LINK_TTL_S): Promise<{ token: string; meta: LinkMeta } | null> {
    const record = await this.storage.get<UploadRecord>(`up:${upload}`);
    if (!record || !Array.isArray(parts) || parts.length !== record.parts) return null;
    const list = parts.map((p: any) => ({ partNumber: Number(p?.n), etag: String(p?.etag ?? "") }));
    if (list.some((p, i) => p.partNumber !== i + 1 || !p.etag)) return null;
    const multipart = this.bucket.resumeMultipartUpload(record.key, record.uploadId);
    const object = await multipart.complete(list);
    await this.storage.delete(`up:${upload}`);
    if (object.size !== record.size) {
      await this.bucket.delete(record.key);
      return null;
    }
    const meta: LinkMeta = {
      key: record.key, filename: record.filename, mimetype: record.mimetype, size: record.size,
      expiresAt: now + ttlS * 1000, left: MAX_DOWNLOADS,
    };
    return { token: randomToken(32), meta };
  }

  async abort(upload: string): Promise<boolean> {
    const record = await this.storage.get<UploadRecord>(`up:${upload}`);
    if (!record) return false;
    await this.storage.delete(`up:${upload}`);
    await this.bucket.resumeMultipartUpload(record.key, record.uploadId).abort().catch(() => undefined);
    return true;
  }

  /** Uploads older than an hour are aborted. */
  async sweep(now = Date.now(), keys: string[]): Promise<void> {
    for (const key of keys) {
      if (!key.startsWith("up:")) continue;
      const record = await this.storage.get<UploadRecord>(key);
      if (record && now - record.createdAt >= UPLOAD_TTL_MS) await this.abort(key.slice(3));
    }
  }

  private async ensureAlarm(at: number): Promise<void> {
    const current = await this.storage.getAlarm();
    if (current === null || current > at) await this.storage.setAlarm(at);
  }
}

/** mcp.RELAY_FILES.5 — one link: its downloads and its end. */
export class LinkFile {
  constructor(private readonly storage: FilesStorage, private readonly bucket: FilesBucket) {}

  async init(meta: LinkMeta): Promise<void> {
    await this.storage.put("meta", meta);
    await this.storage.setAlarm(meta.expiresAt);
  }

  /** A download: the file's meta and one use fewer, or null (unknown, expired or used up). `peek` uses nothing. */
  async take(now = Date.now(), peek = false): Promise<LinkMeta | null> {
    const meta = await this.storage.get<LinkMeta>("meta");
    if (!meta || now >= meta.expiresAt || meta.left <= 0) return null;
    if (!peek) await this.storage.put("meta", { ...meta, left: meta.left - 1 });
    return meta;
  }

  /** mcp.RELAY_FILES.5 — at expiry the object and the link go. */
  async expire(): Promise<void> {
    const meta = await this.storage.get<LinkMeta>("meta");
    if (meta) await this.bucket.delete(meta.key).catch(() => undefined);
    await this.storage.deleteAll();
  }
}

/** mcp.RELAY_FILES.8 — link creations and their bytes per UTC day (aggregated, never one row per call). */
export class FileTotals {
  constructor(private readonly storage: FilesStorage) {}
  async count(bytes: number, now = Date.now()): Promise<void> {
    const day = new Date(now).toISOString().slice(0, 10);
    const row = (await this.storage.get<{ links: number; bytes: number }>(`d:${day}`)) ?? { links: 0, bytes: 0 };
    await this.storage.put(`d:${day}`, { links: row.links + 1, bytes: row.bytes + bytes });
  }
  async day(day: string): Promise<{ links: number; bytes: number }> {
    return (await this.storage.get<{ links: number; bytes: number }>(`d:${day}`)) ?? { links: 0, bytes: 0 };
  }
}

// ─── the Durable Object ─────────────────────────────────────────────────────

interface DoStorage extends FilesStorage {
  list<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
}

/**
 * mcp.RELAY_FILES — one class, three kinds of instance by name: `acct:<accountRef>` (uploads, rate limit),
 * `link:<token>` (downloads, expiry) and `totals` (per-day counts).
 */
export class MediaFiles extends DurableObject<Env> {
  private get storage(): DoStorage {
    return (this.ctx as unknown as { storage: DoStorage }).storage;
  }
  private get bucket(): FilesBucket {
    return this.env.FILES as unknown as FilesBucket;
  }
  private account(): AccountFiles {
    return new AccountFiles(this.storage, this.bucket);
  }

  async create(input: { size: unknown; sha256: unknown; filename: unknown; mimetype: unknown }): Promise<CreateAnswer> {
    return this.account().create(input);
  }
  async partTarget(upload: string, n: number) {
    return this.account().partTarget(upload, n);
  }
  async complete(upload: string, parts: unknown): Promise<{ token: string; meta: LinkMeta } | null> {
    return this.account().complete(upload, parts, Date.now(), linkTtl(this.env));
  }
  async abort(upload: string): Promise<boolean> {
    return this.account().abort(upload);
  }
  async init(meta: LinkMeta): Promise<void> {
    await this.storage.put("kind", "link");
    return new LinkFile(this.storage, this.bucket).init(meta);
  }
  async take(peek = false): Promise<LinkMeta | null> {
    return new LinkFile(this.storage, this.bucket).take(Date.now(), peek);
  }
  async count(bytes: number): Promise<void> {
    return new FileTotals(this.storage).count(bytes);
  }
  async day(day: string) {
    return new FileTotals(this.storage).day(day);
  }

  async alarm(): Promise<void> {
    if ((await this.storage.get("kind")) === "link") {
      await new LinkFile(this.storage, this.bucket).expire();
      return;
    }
    const now = Date.now();
    const uploads = await this.storage.list<UploadRecord>({ prefix: "up:" });
    await this.account().sweep(now, [...uploads.keys()]);
    const left = await this.storage.list<UploadRecord>({ prefix: "up:" });
    if (left.size > 0) await this.storage.setAlarm(Math.min(...[...left.values()].map((r) => r.createdAt + UPLOAD_TTL_MS)));
  }
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Part-Sha256",
  "Access-Control-Max-Age": "86400",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
function problem(status: number, code: string, detail: string): Response {
  return new Response(JSON.stringify({ type: "about:blank", status, code, detail }), {
    status,
    headers: { ...CORS, "Content-Type": "application/problem+json", "Cache-Control": "no-store" },
  });
}

type Stub = {
  create(i: unknown): Promise<CreateAnswer>;
  partTarget(u: string, n: number): Promise<{ record: UploadRecord; length: number } | null>;
  complete(u: string, p: unknown): Promise<{ token: string; meta: LinkMeta } | null>;
  abort(u: string): Promise<boolean>;
  init(m: LinkMeta): Promise<void>;
  take(peek?: boolean): Promise<LinkMeta | null>;
  count(bytes: number): Promise<void>;
};
function stub(env: Env, name: string): Stub {
  const ns = env.MEDIA_FILES as DurableObjectNamespace;
  return ns.get(ns.idFromName(name)) as unknown as Stub;
}

const UPLOAD_ID = /^[A-Za-z0-9_-]{16,64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * chatgpt-files.DOWNLOAD.1, LIMITS.1 — a link for bytes the relay already holds (a small file's answer), through the same
 * upload, link and expiry code as the extension's. Its links are counted apart from the extension's large files, so many
 * small ones never use up the account's large-file links. Null: links off, or the limit reached.
 */
export async function createLinkFromBytes(
  env: Env,
  accountRef: string,
  bytes: Uint8Array,
  file: { filename: unknown; mimetype: unknown },
): Promise<{ download_url: string; expires_in: number; sha256: string } | null> {
  if (!filesOn(env)) return null;
  const account = stub(env, `acct:${accountRef}:small`);
  const sha256 = await sha256Hex(bytes);
  const created = await account.create({ size: bytes.length, sha256, filename: file.filename, mimetype: file.mimetype });
  if (!created.ok) return null;
  try {
    const parts: Array<{ n: number; etag: string }> = [];
    for (let n = 1; n <= created.parts; n++) {
      const target = await account.partTarget(created.upload, n);
      if (!target) throw new Error("upload gone");
      const start = (n - 1) * PART_BYTES;
      const part = await (env.FILES as unknown as FilesBucket)
        .resumeMultipartUpload(target.record.key, target.record.uploadId)
        .uploadPart(n, bytes.slice(start, start + target.length));
      parts.push({ n, etag: part.etag });
    }
    const done = await account.complete(created.upload, parts);
    if (!done) throw new Error("upload incomplete");
    return { ...(await publishLink(env, done)), sha256 };
  } catch (error) {
    await account.abort(created.upload).catch(() => undefined);
    throw error;
  }
}

/** mcp.RELAY_FILES.4, 8 — a completed upload's link, counted per day. */
async function publishLink(env: Env, done: { token: string; meta: LinkMeta }): Promise<{ download_url: string; expires_in: number }> {
  await stub(env, `link:${done.token}`).init(done.meta);
  await stub(env, "totals").count(done.meta.size).catch(() => undefined);
  console.log(`[files] link created size=${done.meta.size}`);
  return { download_url: `${linksOrigin(env)}/files/${done.token}`, expires_in: Math.round((done.meta.expiresAt - Date.now()) / 1000) };
}

/** mcp.RELAY_FILES — the /files routes, or null when the path is not one of them. */
export async function handleFilesRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/files/")) return null;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!filesOn(env)) return problem(404, "not_found", "Download links are not available.");
  const parts = url.pathname.split("/").filter(Boolean); // ["files", ...]

  // GET /files/<token> — the download (RELAY_FILES.4-6).
  if (parts.length === 2 && parts[1] !== "uploads" && (request.method === "GET" || request.method === "HEAD")) {
    const token = parts[1];
    if (!TOKEN.test(token)) return problem(410, "gone", "This download link has expired or was used up.");
    const meta = await stub(env, `link:${token}`).take(request.method === "HEAD");
    if (!meta) return problem(410, "gone", "This download link has expired or was used up.");
    const object = request.method === "HEAD" ? null : await (env.FILES as R2Bucket).get(meta.key);
    if (request.method === "GET" && !object) return problem(410, "gone", "This download link has expired or was used up.");
    return new Response(object?.body ?? null, {
      status: 200,
      headers: {
        "Content-Type": meta.mimetype || "application/octet-stream",
        "Content-Length": String(meta.size),
        "Content-Disposition": contentDisposition(meta.filename),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  if (parts[1] !== "uploads") return problem(404, "not_found", "No resource here.");
  // mcp.RELAY_FILES.2 — the call's ticket, nothing else.
  const auth = request.headers.get("Authorization") ?? "";
  const accountRef = await verifyTicket(env.EPHEMERAL_STATE_SECRET, auth.startsWith("Bearer ") ? auth.slice(7) : null);
  if (!accountRef) return problem(401, "invalid_ticket", "Missing or expired upload ticket.");
  const account = stub(env, `acct:${accountRef}`);

  if (parts.length === 2 && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return problem(400, "bad_json", "The body must be JSON.");
    }
    const created = await account.create({ size: body.size, sha256: body.sha256, filename: body.filename, mimetype: body.mimetype });
    if (!created.ok) return problem(created.status, created.code, created.detail);
    return json(201, { upload: created.upload, part_bytes: created.part_bytes, parts: created.parts });
  }

  const upload = parts[2] ?? "";
  if (!UPLOAD_ID.test(upload)) return problem(404, "not_found", "Unknown upload.");

  if (parts.length === 5 && parts[3] === "parts" && request.method === "PUT") {
    const n = Number(parts[4]);
    const target = await account.partTarget(upload, n);
    if (!target) return problem(404, "not_found", "Unknown upload or part.");
    const declared = Number(request.headers.get("Content-Length") ?? target.length);
    if (declared !== target.length) return problem(400, "bad_part_size", `Part ${n} must be ${target.length} bytes.`);
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength !== target.length) return problem(400, "bad_part_size", `Part ${n} must be ${target.length} bytes.`);
    // mcp.RELAY_FILES.3 — the part's SHA-256 is checked before it is stored.
    const want = (request.headers.get("X-Part-Sha256") ?? "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(want) || want !== (await sha256Hex(bytes))) {
      return problem(400, "part_sha256_mismatch", "The part does not match its SHA-256.");
    }
    const part = await (env.FILES as unknown as FilesBucket).resumeMultipartUpload(target.record.key, target.record.uploadId).uploadPart(n, bytes);
    return json(200, { etag: part.etag });
  }

  if (parts.length === 4 && parts[3] === "complete" && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return problem(400, "bad_json", "The body must be JSON.");
    }
    const done = await account.complete(upload, body.parts);
    if (!done) return problem(400, "incomplete", "The upload's parts or size do not match.");
    return json(200, await publishLink(env, done));
  }

  if (parts.length === 3 && request.method === "DELETE") {
    await account.abort(upload);
    return new Response(null, { status: 204, headers: CORS });
  }

  return problem(405, "method_not_allowed", "Not allowed here.");
}
