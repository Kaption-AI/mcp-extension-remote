/**
 * mcp.RELAY_FILES (Kaption-AI monorepo kext/features/mcp/mcp.feature.yaml) — uploads in parts, reassembly with a
 * byte-for-byte SHA-256 match, the link's expiry, deletion and download limit, the ticket, the rate limit and the
 * per-day totals. In-memory stand-ins for R2 and the Durable Object storage; the real ones run in `wrangler dev`
 * (scripts/e2e-media-links.mjs).
 */
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { createHash, randomBytes } from "crypto";
import {
  AccountFiles,
  LINKS_PER_HOUR,
  LinkFile,
  MAX_DOWNLOADS,
  PART_BYTES,
  contentDisposition,
  handleFilesRequest,
  mediaLinksOffer,
  uploadOrigin,
  linksOrigin,
  mintTicket,
  verifyTicket,
  type FilesBucket,
  type FilesStorage,
  type LinkMeta,
} from "./media-links";

const SECRET = "test-ephemeral-secret-0123456789";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

class MemStorage implements FilesStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(k: string) { return structuredClone(this.data.get(k)) as T | undefined; }
  async put<T>(k: string, v: T) { this.data.set(k, structuredClone(v)); }
  async delete(k: string) { return this.data.delete(k); }
  async deleteAll() { this.data.clear(); this.alarm = null; }
  async setAlarm(at: number) { this.alarm = at; }
  async getAlarm() { return this.alarm; }
  async list<T>(o: { prefix?: string } = {}) {
    return new Map([...this.data].filter(([k]) => k.startsWith(o.prefix ?? "")) as [string, T][]);
  }
}

class MemBucket implements FilesBucket {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  uploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; contentType?: string }>();
  async createMultipartUpload(key: string, o?: { httpMetadata?: Record<string, string> }) {
    const uploadId = `mp-${this.uploads.size + 1}`;
    this.uploads.set(uploadId, { key, parts: new Map(), contentType: o?.httpMetadata?.contentType });
    return { uploadId, key };
  }
  resumeMultipartUpload(key: string, uploadId: string) {
    const up = this.uploads.get(uploadId);
    return {
      uploadPart: async (n: number, v: ArrayBuffer | Uint8Array) => {
        if (!up || up.key !== key) throw new Error("no upload");
        up.parts.set(n, new Uint8Array(v instanceof Uint8Array ? v : new Uint8Array(v)));
        return { partNumber: n, etag: `etag-${n}-${sha(up.parts.get(n)!).slice(0, 8)}` };
      },
      complete: async (parts: Array<{ partNumber: number; etag: string }>) => {
        if (!up) throw new Error("no upload");
        const chunks = parts.map((p) => up.parts.get(p.partNumber)!);
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let o = 0;
        for (const c of chunks) { bytes.set(c, o); o += c.length; }
        this.objects.set(key, { bytes, contentType: up.contentType });
        this.uploads.delete(uploadId);
        return { size: bytes.length };
      },
      abort: async () => { this.uploads.delete(uploadId); },
    };
  }
  async delete(key: string) { this.objects.delete(key); }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { body: new Blob([o.bytes as BlobPart]).stream(), size: o.bytes.length } : null;
  }
}

/** A Durable Object namespace whose instances run AccountFiles / LinkFile / totals on memory storage. */
function fakeEnv() {
  const bucket = new MemBucket();
  const stores = new Map<string, MemStorage>();
  const storeOf = (name: string) => stores.get(name) ?? (stores.set(name, new MemStorage()), stores.get(name)!);
  const MEDIA_FILES = {
    idFromName: (name: string) => name,
    get: (name: string) => {
      const s = storeOf(name);
      return {
        create: (i: any) => new AccountFiles(s, bucket).create(i),
        partTarget: (u: string, n: number) => new AccountFiles(s, bucket).partTarget(u, n),
        complete: (u: string, p: unknown) => new AccountFiles(s, bucket).complete(u, p),
        abort: (u: string) => new AccountFiles(s, bucket).abort(u),
        init: async (m: LinkMeta) => { await s.put("kind", "link"); return new LinkFile(s, bucket).init(m); },
        take: (peek = false) => new LinkFile(s, bucket).take(Date.now(), peek),
        count: async (bytes: number) => {
          const day = new Date().toISOString().slice(0, 10);
          const row: any = (await s.get(`d:${day}`)) ?? { links: 0, bytes: 0 };
          await s.put(`d:${day}`, { links: row.links + 1, bytes: row.bytes + bytes });
        },
      };
    },
  };
  const env: any = { FILES: bucket, MEDIA_FILES, EPHEMERAL_STATE_SECRET: SECRET, MEDIA_LINKS: "on", MEDIA_LINKS_ORIGIN: "https://mcp.kaptionai.com" };
  return { env, bucket, stores, storeOf };
}

const req = (method: string, path: string, init: { ticket?: string; body?: BodyInit; headers?: Record<string, string> } = {}) =>
  new Request(`https://mcp.kaptionai.com${path}`, {
    method,
    body: init.body,
    headers: { ...(init.ticket ? { Authorization: `Bearer ${init.ticket}` } : {}), ...(init.headers ?? {}) },
  });

/** Upload `file` the way the extension's bridge does; returns the complete answer. */
async function upload(env: any, ticket: string, file: Uint8Array, opts: { badPart?: number } = {}) {
  const created = await handleFilesRequest(req("POST", "/files/uploads", { ticket, body: JSON.stringify({ size: file.length, sha256: sha(file), filename: "Relatório final.pdf", mimetype: "application/pdf" }), headers: { "Content-Type": "application/json" } }), env);
  expect(created!.status).toBe(201);
  const { upload: id, part_bytes } = await created!.json() as any;
  const parts: any[] = [];
  for (let n = 1, off = 0; off < file.length; n++, off += part_bytes) {
    const part = file.subarray(off, off + part_bytes);
    const res = await handleFilesRequest(req("PUT", `/files/uploads/${id}/parts/${n}`, { ticket, body: part as BodyInit, headers: { "X-Part-Sha256": n === opts.badPart ? "00".repeat(32) : sha(part), "Content-Length": String(part.length) } }), env);
    if (n === opts.badPart) return { badPart: res!, id };
    expect(res!.status).toBe(200);
    parts.push({ n, etag: ((await res!.json()) as any).etag });
  }
  const done = await handleFilesRequest(req("POST", `/files/uploads/${id}/complete`, { ticket, body: JSON.stringify({ parts }) }), env);
  return { done: done!, id };
}

afterEach(() => vi.useRealTimers());

describe("mcp.RELAY_FILES.2 the upload ticket", () => {
  it("verifies for its account, never with another secret, a changed payload, or after 15 minutes", async () => {
    const now = 1_800_000_000_000;
    const t = await mintTicket(SECRET, "acct-ref-1", now);
    expect(await verifyTicket(SECRET, t, now + 1000)).toBe("acct-ref-1");
    expect(await verifyTicket("other-secret", t, now)).toBeNull();
    const [p, s] = t.split(".");
    expect(await verifyTicket(SECRET, `${p}x.${s}`, now)).toBeNull();
    expect(await verifyTicket(SECRET, t, now + 15 * 60_000 + 1)).toBeNull();
    expect(await verifyTicket(SECRET, null)).toBeNull();
    expect(t).not.toMatch(/1555/);
  });
});

describe("mcp.RELAY_FILES.1 the offer on download_media", () => {
  it("offers v1 with an upload URL on the Kaption origin, 8 MiB parts, 2 GiB, 1 hour", async () => {
    const { env } = fakeEnv();
    const offer = await mediaLinksOffer(env, "acct-ref-1");
    expect(offer).toMatchObject({ v: 1, upload_url: "https://mcp.kaptionai.com/files/uploads", part_bytes: PART_BYTES, max_bytes: 2 * 1024 ** 3, expires_in: 3600 });
    expect(await verifyTicket(SECRET, offer!.ticket as string)).toBe("acct-ref-1");
  });
  it("in production uploads go to mcp-ext.kaptionai.com (on every client's egress list); links stay on mcp.kaptionai.com", async () => {
    const { env } = fakeEnv();
    const prod = { ...env, MEDIA_LINKS_ORIGIN: undefined };
    const offer = await mediaLinksOffer(prod, "acct-ref-1");
    expect(offer!.upload_url).toBe("https://mcp-ext.kaptionai.com/files/uploads");
    expect(uploadOrigin(prod)).toBe("https://mcp-ext.kaptionai.com");
    expect(linksOrigin(prod)).toBe("https://mcp.kaptionai.com");
    expect(uploadOrigin({ MEDIA_UPLOAD_ORIGIN: "https://x.kaptionai.com/" })).toBe("https://x.kaptionai.com");
  });
  it("offers nothing with MEDIA_LINKS off, without the bucket, or without an account", async () => {
    const { env } = fakeEnv();
    expect(await mediaLinksOffer({ ...env, MEDIA_LINKS: "off" }, "a")).toBeNull();
    expect(await mediaLinksOffer({ ...env, FILES: undefined }, "a")).toBeNull();
    expect(await mediaLinksOffer(env, null)).toBeNull();
  });
});

describe("mcp.RELAY_FILES.3-6 upload, link, download", () => {
  let env: any;
  let bucket: MemBucket;
  let ticket: string;
  beforeEach(async () => {
    ({ env, bucket } = fakeEnv());
    ticket = await mintTicket(SECRET, "acct-ref-1");
  });

  it("a 21 MB file in 8 MiB parts downloads byte for byte (SHA-256 match) with the right headers", async () => {
    const file = new Uint8Array(randomBytes(21 * 1024 * 1024 + 5));
    const { done } = (await upload(env, ticket, file)) as { done: Response };
    expect(done.status).toBe(200);
    const link = (await done.json()) as any;
    expect(link.expires_in).toBe(3600);
    const token = link.download_url.split("/files/")[1];
    expect(link.download_url).toBe(`https://mcp.kaptionai.com/files/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const res = (await handleFilesRequest(req("GET", `/files/${token}`), env))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="Relat_rio final.pdf"; filename*=UTF-8''Relat%C3%B3rio%20final.pdf`);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(sha(new Uint8Array(await res.arrayBuffer()))).toBe(sha(file));
    // Only one object, under links/.
    expect([...bucket.objects.keys()].every((k) => k.startsWith("links/"))).toBe(true);
  });

  it(`mcp.RELAY_FILES.5 at most ${MAX_DOWNLOADS} downloads, then 410; HEAD uses none`, async () => {
    const { done } = (await upload(env, ticket, new Uint8Array(randomBytes(1000)))) as { done: Response };
    const token = ((await done.json()) as any).download_url.split("/files/")[1];
    expect((await handleFilesRequest(req("HEAD", `/files/${token}`), env))!.status).toBe(200);
    for (let i = 0; i < MAX_DOWNLOADS; i++) expect((await handleFilesRequest(req("GET", `/files/${token}`), env))!.status).toBe(200);
    expect((await handleFilesRequest(req("GET", `/files/${token}`), env))!.status).toBe(410);
  });

  it("mcp.RELAY_FILES.5 after 1 hour the link answers 410, and the alarm deletes the object", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    const { done } = (await upload(env, ticket, new Uint8Array(randomBytes(2000)))) as { done: Response };
    const token = ((await done.json()) as any).download_url.split("/files/")[1];
    vi.setSystemTime(Date.now() + 3600_000 + 1);
    expect((await handleFilesRequest(req("GET", `/files/${token}`), env))!.status).toBe(410);
    const link = env.MEDIA_FILES.get(`link:${token}`);
    expect(await link.take(true)).toBeNull();
    // The object stays until the link's alarm (next test: LinkFile.expire deletes it).
    expect([...bucket.objects.keys()]).toHaveLength(1);
  });

  it("mcp.RELAY_FILES.5 LinkFile.expire deletes the object and the link's state", async () => {
    const storage = new MemStorage();
    bucket.objects.set("links/x", { bytes: new Uint8Array([1]) });
    const link = new LinkFile(storage, bucket);
    await link.init({ key: "links/x", filename: null, mimetype: "a/b", size: 1, expiresAt: Date.now() + 1000, left: 3 });
    expect(storage.alarm).toBeGreaterThan(Date.now());
    await link.expire();
    expect(bucket.objects.has("links/x")).toBe(false);
    expect(storage.data.size).toBe(0);
  });

  it("mcp.RELAY_FILES.3 a part that does not match its SHA-256 is refused (400) and nothing is stored", async () => {
    const { badPart } = (await upload(env, ticket, new Uint8Array(randomBytes(9 * 1024 * 1024)), { badPart: 2 })) as any;
    expect(badPart.status).toBe(400);
    expect(((await badPart.json()) as any).code).toBe("part_sha256_mismatch");
    expect(bucket.objects.size).toBe(0);
  });

  it("a part of the wrong length is refused", async () => {
    const created = await handleFilesRequest(req("POST", "/files/uploads", { ticket, body: JSON.stringify({ size: 10 * 1024 * 1024, sha256: "ab".repeat(32) }) }), env);
    const { upload: id } = (await created!.json()) as any;
    const part = new Uint8Array(100);
    const res = await handleFilesRequest(req("PUT", `/files/uploads/${id}/parts/1`, { ticket, body: part as BodyInit, headers: { "X-Part-Sha256": sha(part) } }), env);
    expect(res!.status).toBe(400);
  });

  it("mcp.RELAY_FILES.2 no ticket, a bad ticket or another account's upload: refused", async () => {
    expect((await handleFilesRequest(req("POST", "/files/uploads", { body: "{}" }), env))!.status).toBe(401);
    expect((await handleFilesRequest(req("POST", "/files/uploads", { ticket: "x.y", body: "{}" }), env))!.status).toBe(401);
    const created = await handleFilesRequest(req("POST", "/files/uploads", { ticket, body: JSON.stringify({ size: 100, sha256: "ab".repeat(32) }) }), env);
    const { upload: id } = (await created!.json()) as any;
    const other = await mintTicket(SECRET, "acct-ref-2");
    const part = new Uint8Array(100);
    expect((await handleFilesRequest(req("PUT", `/files/uploads/${id}/parts/1`, { ticket: other, body: part as BodyInit, headers: { "X-Part-Sha256": sha(part) } }), env))!.status).toBe(404);
  });

  it("refuses a size over 2 GB and a bad sha256", async () => {
    expect((await handleFilesRequest(req("POST", "/files/uploads", { ticket, body: JSON.stringify({ size: 3 * 1024 ** 3, sha256: "ab".repeat(32) }) }), env))!.status).toBe(400);
    expect((await handleFilesRequest(req("POST", "/files/uploads", { ticket, body: JSON.stringify({ size: 10, sha256: "zz" }) }), env))!.status).toBe(400);
  });

  it("DELETE aborts the multipart upload", async () => {
    const created = await handleFilesRequest(req("POST", "/files/uploads", { ticket, body: JSON.stringify({ size: 100, sha256: "ab".repeat(32) }) }), env);
    const { upload: id } = (await created!.json()) as any;
    expect(bucket.uploads.size).toBe(1);
    expect((await handleFilesRequest(req("DELETE", `/files/uploads/${id}`, { ticket }), env))!.status).toBe(204);
    expect(bucket.uploads.size).toBe(0);
  });

  it("an unknown or malformed token is 410, never a hint", async () => {
    expect((await handleFilesRequest(req("GET", `/files/${"A".repeat(43)}`), env))!.status).toBe(410);
    expect((await handleFilesRequest(req("GET", "/files/short"), env))!.status).toBe(410);
  });

  it("mcp.RELAY_FILES.8 link creations are counted per day, aggregated", async () => {
    const { env: e, storeOf } = fakeEnv();
    const t = await mintTicket(SECRET, "acct-ref-9");
    await upload(e, t, new Uint8Array(randomBytes(100)));
    await upload(e, t, new Uint8Array(randomBytes(200)));
    const day = new Date().toISOString().slice(0, 10);
    expect(await storeOf("totals").get(`d:${day}`)).toEqual({ links: 2, bytes: 300 });
  });
});

describe("mcp.RELAY_FILES.7 per-account rate limit", () => {
  it(`allows ${LINKS_PER_HOUR} creations an hour, then 429`, async () => {
    const storage = new MemStorage();
    const files = new AccountFiles(storage, new MemBucket());
    const now = Date.now();
    for (let i = 0; i < LINKS_PER_HOUR; i++) expect((await files.create({ size: 10, sha256: "ab".repeat(32), filename: null, mimetype: null }, now + i)).ok).toBe(true);
    expect(await files.create({ size: 10, sha256: "ab".repeat(32), filename: null, mimetype: null }, now + 100)).toMatchObject({ ok: false, status: 429 });
    expect((await files.create({ size: 10, sha256: "ab".repeat(32), filename: null, mimetype: null }, now + 3_600_001)).ok).toBe(true);
  });
});

describe("mcp.RELAY_FILES.6 Content-Disposition", () => {
  it("quotes safely and keeps the UTF-8 name", () => {
    expect(contentDisposition('a"b/c\\d.pdf')).toBe(`attachment; filename="a_b_c_d.pdf"; filename*=UTF-8''a_b_c_d.pdf`);
    expect(contentDisposition(null)).toBe(`attachment; filename="download"; filename*=UTF-8''download`);
    expect(contentDisposition("日本.txt")).toContain("filename*=UTF-8''%E6%97%A5%E6%9C%AC.txt");
  });
});
