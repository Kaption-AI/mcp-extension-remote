/** chatgpt-files — files between ChatGPT and Kaption (features/mcp-relay/chatgpt-files.feature.yaml). */
import { createHash, randomBytes } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("agents/mcp", () => ({
  McpAgent: class McpAgent {
    props: unknown;
    constructor(public ctx: any, public env: unknown) {}
    async setInitializeRequest(request: unknown) { await this.ctx.storage.put("initializeRequest", request); }
  },
}));
vi.mock("./otp", () => ({
  validateJwt: vi.fn(async () => "15555550100"),
  deriveAccountRef: vi.fn(async () => "acct_test"),
  validateExtensionSession: vi.fn(async () => null),
  sanitizeAccountRefForLog: (ref: string) => ref,
  normalizeAndValidatePhone: (p: string) => p,
}));

import { bytesToBase64, FILE_MAX_BYTES, fileNameAndMime, isChatGptSession, isFetchableFileUrl, withChatGptFile } from "./chatgpt-files";
import { ClaudeDirectoryMCP } from "./claude-directory-mcp";
import { AccountFiles, handleFilesRequest, LinkFile, LINKS_PER_HOUR } from "./media-links";
import { RelayMCP } from "./relay-mcp";
import { FakeKV } from "./test-support/fake-kv";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const PDF = new Uint8Array(Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(5000)]));
const FILE = { download_url: "https://files.oaiusercontent.com/file-1?sig=secret", file_id: "file_1", mime_type: "application/pdf", file_name: "Quote 12.pdf" };
const SEND = { conversation_id: "15555550101@c.us", message: "Here it is" };

function serve(body: BodyInit | null = PDF as BodyInit, init: ResponseInit = {}) {
  const mock = vi.fn(async (_url: unknown, _init?: unknown) => new Response(body, init));
  vi.stubGlobal("fetch", mock);
  return mock;
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** R2 and the MediaFiles object in memory. */
function fakeFiles() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Map<number, Uint8Array>>();
  const bucket: any = {
    async createMultipartUpload(key: string) { const uploadId = `u${uploads.size}`; uploads.set(uploadId, new Map()); return { uploadId, key }; },
    resumeMultipartUpload: (key: string, id: string) => ({
      async uploadPart(n: number, v: any) { uploads.get(id)!.set(n, new Uint8Array(v)); return { partNumber: n, etag: `e${n}` }; },
      async complete(parts: any[]) { const all = Buffer.concat(parts.map((p) => uploads.get(id)!.get(p.partNumber)!)); objects.set(key, all); return { size: all.length }; },
      async abort() { uploads.delete(id); },
    }),
    async delete(key: string) { objects.delete(key); },
    async get(key: string) { const o = objects.get(key); return o ? { body: new Blob([o as BlobPart]).stream() } : null; },
  };
  const stores = new Map<string, any>();
  const storage = (name: string) => {
    if (!stores.has(name)) {
      const d = new Map<string, any>();
      stores.set(name, { get: async (k: string) => structuredClone(d.get(k)), put: async (k: string, v: any) => void d.set(k, structuredClone(v)), delete: async (k: string) => d.delete(k), deleteAll: async () => d.clear(), setAlarm: async () => {}, getAlarm: async () => null });
    }
    return stores.get(name);
  };
  const MEDIA_FILES = {
    idFromName: (n: string) => n,
    get: (n: string) => {
      const a = new AccountFiles(storage(n), bucket);
      const l = new LinkFile(storage(n), bucket);
      return { create: (i: any) => a.create(i), partTarget: (u: string, k: number) => a.partTarget(u, k), complete: (u: string, p: any) => a.complete(u, p), abort: (u: string) => a.abort(u), init: (m: any) => l.init(m), take: (peek?: boolean) => l.take(Date.now(), peek), count: async () => {} };
    },
  };
  return { env: { FILES: bucket, MEDIA_FILES, EPHEMERAL_STATE_SECRET: "test-secret-0123456789", MEDIA_LINKS: "on" }, stores };
}

async function session(name: string, opts: { oauth?: string; answer?: unknown; env?: Record<string, unknown>; Agent?: typeof RelayMCP; rehydrate?: boolean } = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  const room = {
    async watchManage() { return { manage_kaption: true, plans: true, export_chat: true }; },
    async meteringPhone() { return "15555550100"; },
    async handleMcpRequestSettled(method: string, params: any) { calls.push({ method, params }); return { ok: true, result: opts.answer ?? { ok: true, queued: true } }; },
  };
  const kv = new FakeKV();
  if (opts.oauth) {
    await kv.put("grant:acct_test:g1", JSON.stringify({ clientId: "c1" }));
    await kv.put("client:c1", JSON.stringify({ clientName: opts.oauth }));
  }
  const files = fakeFiles();
  const env: any = { OAUTH_KV: kv, RELAY_ROOM: { idFromName: (n: string) => n, get: () => room }, USAGE_LEDGER_ENABLED: "off", ...files.env, ...opts.env };
  const data = new Map<string, unknown>();
  const storage = { get: async (k: string) => data.get(k), put: async (k: string, v: unknown) => void data.set(k, v) };
  const request: any = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } } };
  if (opts.rehydrate) data.set("initializeRequest", request);
  const agent: any = new (opts.Agent ?? RelayMCP)({ id: { toString: () => "ab".repeat(32) }, storage, waitUntil: () => {} } as any, env);
  agent.props = { accountRef: "acct_test", ...(opts.oauth ? { grantId: "g1" } : {}) };
  // The agents library's order: init and connect, then the initialize request.
  await agent.init();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await agent.server.connect(serverT);
  if (!opts.rehydrate) await agent.setInitializeRequest(request);
  const client = new Client({ name, version: "1" });
  await client.connect(clientT);
  const call = async (tool: string, args: Record<string, unknown>) => (await client.callTool({ name: tool, arguments: args })) as any;
  const tools = async () => Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t])) as Record<string, any>;
  return { calls, call, tools, env, files };
}

const MEDIA = { message_id: "m1", conversation_id: "c1", type: "document", mimetype: "application/pdf", filename: "Invoice.pdf", size: PDF.length, base64_data: bytesToBase64(PDF) };
const OTHERS: Array<[string, string | undefined]> = [["claude-ai", "Claude"], ["claude-code", "Claude Code"], ["codex-mcp-client", "Codex"], ["openai-mcp", "Codex"], ["cursor-vscode", "Cursor"], ["some-app", undefined]];

describe("chatgpt-files.DETECT", () => {
  it("DETECT.1-2 — ChatGPT by either name; Codex never", () => {
    expect(isChatGptSession("openai-mcp", null)).toBe(true);
    expect(isChatGptSession("ChatGPT", null)).toBe(true);
    expect(isChatGptSession(null, "ChatGPT")).toBe(true);
    // What an ordinary ChatGPT chat really sends with a tool call (live test, 2027-01-01).
    expect(isChatGptSession("openai-mcp (Codex)", "ChatGPT")).toBe(true);
    expect(isChatGptSession("openai-mcp (Codex)", null)).toBe(true);
    expect(isChatGptSession("codex-mcp-client", "ChatGPT")).toBe(false);
    for (const [name, oauth] of OTHERS) expect(isChatGptSession(name, oauth), `${name}/${oauth}`).toBe(false);
    expect(isChatGptSession(null, null)).toBe(false);
  });

  it("DETECT.3 — known from initialize alone, from the registration alone, and after the session was evicted", async () => {
    for (const s of [await session("openai-mcp"), await session("x", { oauth: "ChatGPT" }), await session("openai-mcp (Codex)", { oauth: "ChatGPT" }), await session("openai-mcp", { rehydrate: true })]) {
      expect((await s.tools()).send_message.inputSchema.properties.file).toBeDefined();
    }
  });

  it("DETECT.4 — never on the Claude Directory address", async () => {
    const s = await session("openai-mcp", { Agent: ClaudeDirectoryMCP as any, answer: MEDIA });
    const tools = await s.tools();
    expect(JSON.stringify(tools)).not.toContain("openai/fileParams");
    expect((await s.call("download_media", { message_id: "m1", conversation_id: "c1" })).structuredContent.result).toEqual(MEDIA);
  });
});

describe("chatgpt-files: every other client is unchanged", () => {
  it.each(OTHERS)("%s (%s) — same tools as with the switch off, same base64, inline attachment untouched, no fetch", async (name, oauth) => {
    const fetched = serve();
    const on = await session(name, { oauth, answer: MEDIA });
    const off = await session(name, { oauth, answer: MEDIA, env: { CHATGPT_FILES: "off" } });
    const listed = await on.tools();
    expect(listed).toEqual(await off.tools());
    expect(JSON.stringify(listed)).not.toContain("openai/fileParams");
    expect(listed.send_message.inputSchema.properties.file).toBeUndefined();
    expect(listed.download_media.description).toContain("Files up to 12 MB come back as base64_data");
    const res = await on.call("download_media", { message_id: "m1", conversation_id: "c1" });
    expect(res).toEqual(await off.call("download_media", { message_id: "m1", conversation_id: "c1" }));
    expect(res.structuredContent.result).toEqual(MEDIA);
    const attachment = { name: "a.pdf", mime: "application/pdf", size: 4, dataB64: "JVBERg==".slice(0, 8) };
    await on.call("send_message", { ...SEND, attachment });
    expect(on.calls.at(-1)!.params).toEqual({ ...SEND, attachment });
    await on.call("send_message", { ...SEND, attachment: { ref: "a".repeat(64) } });
    expect(on.calls.at(-1)!.params.attachment).toEqual({ ref: "a".repeat(64) });
    // A file these clients were never offered is dropped, as any unknown field always was.
    await on.call("send_message", { ...SEND, file: FILE });
    expect(on.calls.at(-1)!.params).toEqual(SEND);
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("chatgpt-files.ATTACH", () => {
  it("ATTACH.1 — the listed schema is exactly what OpenAI's plugin scan requires", async () => {
    const tools = await (await session("openai-mcp", { oauth: "ChatGPT" })).tools();
    for (const name of ["send_message", "manage_scheduled_messages"]) {
      expect(tools[name]._meta["openai/fileParams"]).toEqual(["file"]);
      const file = tools[name].inputSchema.properties.file;
      expect(file.type).toBe("object");
      expect(Object.keys(file.properties).sort()).toEqual(["download_url", "file_id", "file_name", "mime_type"]);
      for (const p of Object.values<any>(file.properties)) expect(p.type).toBe("string");
      expect([...file.required].sort()).toEqual(["download_url", "file_id"]);
      expect(tools[name].inputSchema.required).not.toContain("file");
      expect(tools[name].inputSchema.properties.attachment).toBeDefined();
    }
    expect(Object.values(tools).filter((t) => t._meta?.["openai/fileParams"])).toHaveLength(2);
  });

  it("ATTACH.2 — send_message: the PDF reaches the extension byte for byte as the inline attachment", async () => {
    serve();
    const s = await session("openai-mcp", { oauth: "ChatGPT" });
    const res = await s.call("send_message", { ...SEND, file: FILE });
    expect(res.isError).toBeFalsy();
    const { attachment, ...rest } = s.calls[0].params;
    expect(rest).toEqual(SEND);
    expect(attachment).toMatchObject({ name: "Quote 12.pdf", mime: "application/pdf", size: PDF.length });
    expect(Object.keys(attachment).sort()).toEqual(["dataB64", "mime", "name", "size"]);
    expect(sha(Buffer.from(attachment.dataB64, "base64"))).toBe(sha(PDF));
  });

  it("ATTACH.2 — a local scheduled message takes it too; a call without a file is untouched", async () => {
    const fetched = serve();
    const s = await session("openai-mcp");
    const plan = { action: "create", mode: "local", conversation_id: "15555550101@c.us", datetime: "2027-02-01T10:00:00Z" };
    await s.call("manage_scheduled_messages", { ...plan, file: FILE });
    expect(s.calls[0].params).toMatchObject({ ...plan, attachment: { name: "Quote 12.pdf", size: PDF.length } });
    await s.call("send_message", SEND);
    expect(s.calls[1].params).toEqual(SEND);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("ATTACH.4 — exactly 8 MiB passes; one byte more is refused, with or without Content-Length", async () => {
    const big = new Uint8Array(FILE_MAX_BYTES);
    big.set(Buffer.from("%PDF-"));
    serve(big as BodyInit);
    const sent: any = await withChatGptFile("send_message", { ...SEND, file: FILE });
    expect(sent.attachment.size).toBe(FILE_MAX_BYTES);
    expect(sent.attachment.dataB64.length).toBe(11184812); // the schema's and the extension's maximum
    serve(new Uint8Array(FILE_MAX_BYTES + 1) as BodyInit);
    await expect(withChatGptFile("send_message", { ...SEND, file: FILE })).rejects.toThrow(/larger than 8 MiB/);
    serve("x", { headers: { "Content-Length": String(FILE_MAX_BYTES + 1) } });
    await expect(withChatGptFile("send_message", { ...SEND, file: FILE })).rejects.toThrow(/larger than 8 MiB/);
  });

  it("ATTACH.4 — only public https addresses, also after a redirect, and at most 3 redirects", async () => {
    for (const ok of [FILE.download_url, "https://chatgpt.com/backend-api/x", "https://a.blob.core.windows.net/f"]) expect(isFetchableFileUrl(ok), ok).toBe(true);
    for (const bad of ["http://files.oaiusercontent.com/a", "https://127.0.0.1/a", "https://2130706433/a", "https://[::1]/a", "https://localhost/a", "https://x.internal/a", "https://u:p@example.com/a", "https://example.com:8443/a", "https://mcp.kaptionai.com/files/x", "https://rest.kaption.us/a", "file:///etc/passwd", "data:text/plain,a", "", 5]) {
      expect(isFetchableFileUrl(bad), String(bad)).toBe(false);
    }
    const inward = serve(null, { status: 302, headers: { Location: "https://169.254.169.254/latest" } });
    await expect(withChatGptFile("send_message", { ...SEND, file: FILE })).rejects.toThrow(/not one Kaption can read/);
    expect(inward).toHaveBeenCalledTimes(1);
    const loop = serve(null, { status: 302, headers: { Location: "/again" } });
    await expect(withChatGptFile("send_message", { ...SEND, file: FILE })).rejects.toThrow(/could not read the file/);
    expect(loop).toHaveBeenCalledTimes(4);
  });

  it("ATTACH.5 — every refusal says nothing was sent, hides the address and never reaches the extension", async () => {
    const s = await session("openai-mcp");
    const refused = async (tool: string, args: Record<string, unknown>, why: RegExp) => {
      const res = await s.call(tool, args);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(why);
      expect(res.content[0].text).toContain("Nothing was sent or scheduled.");
      expect(JSON.stringify(res)).not.toContain("sig=secret");
    };
    serve("gone", { status: 403 });
    await refused("send_message", { ...SEND, file: FILE }, /may have expired/);
    serve("<html>sign in</html>");
    await refused("send_message", { ...SEND, file: FILE }, /not a readable PDF/);
    serve("");
    await refused("send_message", { ...SEND, file: FILE }, /is empty/);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error(`connect failed ${FILE.download_url}`); }));
    await refused("send_message", { ...SEND, file: FILE }, /could not read the file/);
    const fetched = serve();
    await refused("send_message", { ...SEND, file: FILE, attachment: { ref: "a".repeat(64) } }, /not both/);
    await refused("manage_scheduled_messages", { action: "create", message: "x", file: FILE }, /text only/);
    await refused("manage_scheduled_messages", { action: "delete", mode: "local", id: "1", file: FILE }, /create or update/);
    expect(fetched).not.toHaveBeenCalled();
    expect(s.calls).toEqual([]);
  });

  it("ATTACH.3 — missing names and types are filled in, unsafe names cleaned", () => {
    expect(fileNameAndMime("a.pdf", undefined, null)).toEqual({ name: "a.pdf", mime: "application/pdf" });
    expect(fileNameAndMime("a.PDF", "application/octet-stream", null)).toEqual({ name: "a.pdf", mime: "application/pdf" });
    expect(fileNameAndMime(undefined, "application/pdf", null)).toEqual({ name: "file.pdf", mime: "application/pdf" });
    expect(fileNameAndMime(undefined, undefined, "image/png; charset=x")).toEqual({ name: "file.png", mime: "image/png" });
    expect(fileNameAndMime("../../x\n/é.docx", undefined, null).name).toBe(".._.._x__é.docx");
    const long = fileNameAndMime(`${"😀".repeat(200)}.pdf`, undefined, null).name;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith("😀.pdf")).toBe(true);
  });
});

describe("chatgpt-files.DOWNLOAD", () => {
  const args = { message_id: "m1", conversation_id: "c1" };
  const read = async (env: any, link: string) => handleFilesRequest(new Request(link), env);

  it("DOWNLOAD.1 — a small PDF comes back as a working private link, with no bytes in the answer", async () => {
    const s = await session("openai-mcp", { oauth: "ChatGPT", answer: MEDIA });
    const res = await s.call("download_media", args);
    const out = res.structuredContent.result;
    expect(JSON.stringify(res)).not.toContain("base64_data");
    expect(out).toMatchObject({ message_id: "m1", filename: "Invoice.pdf", mimetype: "application/pdf", size: PDF.length, delivery: "link", sha256: sha(PDF) });
    expect(out.download_url).toMatch(/^https:\/\/mcp\.kaptionai\.com\/files\/[\w-]{43}$/);
    expect(out.expires_in).toBeGreaterThan(3590);
    const got = (await read(s.env, out.download_url))!;
    expect(got.headers.get("Content-Disposition")).toContain("attachment; filename=\"Invoice.pdf\"");
    expect(sha(new Uint8Array(await got.arrayBuffer()))).toBe(sha(PDF));
    expect([(await read(s.env, out.download_url))!.status, (await read(s.env, out.download_url))!.status, (await read(s.env, out.download_url))!.status]).toEqual([200, 200, 410]);
  });

  it("DOWNLOAD.1 — a file of two upload parts is whole; export_chat answers a link and keeps its missing report", async () => {
    const big = new Uint8Array(randomBytes(11 * 1024 * 1024));
    const s = await session("openai-mcp", { answer: { ...MEDIA, base64_data: bytesToBase64(big) } });
    const link = (await s.call("download_media", args)).structuredContent.result.download_url;
    expect(sha(new Uint8Array(await (await read(s.env, link))!.arrayBuffer()))).toBe(sha(big));
    const e = await session("openai-mcp", { answer: { filename: "chat.csv", mimetype: "text/csv", size: 3, base64_data: "YSxi", missing: [{ n: 1 }] } });
    const out = (await e.call("export_chat", { chat_id: "c1" })).structuredContent.result;
    expect(out).toMatchObject({ filename: "chat.csv", missing: [{ n: 1 }], delivery: "link" });
    expect(out.base64_data).toBeUndefined();
  });

  it("DOWNLOAD.2 — a large file's own link is kept", async () => {
    const answer = { filename: "v.mp4", delivery: "link", download_url: "https://mcp.kaptionai.com/files/abc", expires_in: 3600 };
    const s = await session("openai-mcp", { answer });
    expect((await s.call("download_media", args)).structuredContent.result).toMatchObject(answer);
  });

  it("DOWNLOAD.3, LIMITS.1, SWITCH.1 — no link possible: base64 as before; the large-file count is never touched", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await session("openai-mcp", { answer: MEDIA });
    for (let i = 0; i < LINKS_PER_HOUR; i++) expect((await s.call("download_media", args)).structuredContent.result.delivery).toBe("link");
    expect((await s.call("download_media", args)).structuredContent.result).toEqual(MEDIA);
    expect(s.files.stores.has("acct:acct_test")).toBe(false);
    for (const env of [{ MEDIA_LINKS: "off" }, { FILES: undefined }, { CHATGPT_FILES: "off" }, { MEDIA_FILES: { idFromName: () => { throw new Error("down"); } } }]) {
      const t = await session("openai-mcp", { answer: MEDIA, env });
      expect((await t.call("download_media", args)).structuredContent.result).toEqual(MEDIA);
    }
  });

  it("DOWNLOAD.4 — the descriptions promise a link, not base64", async () => {
    const tools = await (await session("openai-mcp")).tools();
    for (const name of ["download_media", "export_chat"]) {
      expect(tools[name].description).toContain("download_url, a private link that works for 1 hour");
      expect(tools[name].description).not.toContain("base64_data");
    }
  });

  it("PRIVACY.1 — nothing about a file is logged", async () => {
    const lines: string[] = [];
    for (const k of ["log", "error", "warn"] as const) vi.spyOn(console, k).mockImplementation((...a) => void lines.push(a.join(" ")));
    serve();
    const s = await session("openai-mcp", { answer: MEDIA });
    await s.call("download_media", args);
    await s.call("send_message", { ...SEND, file: FILE });
    expect(lines.join("\n")).not.toMatch(/Invoice|Quote|oaiusercontent|application\/pdf/);
  });
});
