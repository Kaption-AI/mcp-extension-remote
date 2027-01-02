/**
 * chatgpt-files (features/mcp-relay/chatgpt-files.feature.yaml) — files between ChatGPT and Kaption. ChatGPT cannot PUT
 * bytes to an upload address, write a PDF out as base64, or save base64 for the user. So for ChatGPT sessions only:
 *
 *   in:  send_message / manage_scheduled_messages list a top-level `file` (OpenAI's `_meta["openai/fileParams"]`).
 *        ChatGPT passes { download_url, file_id, mime_type?, file_name? }; the relay reads the file and sends the
 *        extension the inline attachment every version already takes.
 *   out: download_media / export_chat answer a private expiring link (media-links.ts) instead of base64_data.
 *
 * Every other client lists and answers exactly what it did before. Nothing about a file is logged.
 */
import { z } from "zod";
import { normalizeMcpClient } from "./client";
import { createLinkFromBytes } from "./media-links";
import type { ToolDefinition } from "./tools";
import type { Env } from "./types";
import { normalizeCloudApp } from "./usage";

/**
 * DETECT.1-2 — ChatGPT, by the session's clientInfo or its OAuth registration. An ordinary ChatGPT chat calls its tools as
 * "openai-mcp (Codex)" (seen in a real chat, 2027-01-01), so that word alone says nothing: only a registration named
 * Codex, or a client that is itself Codex ("codex-mcp-client"), is the Codex app.
 */
export function isChatGptSession(clientName: string | null | undefined, oauthName: string | null | undefined): boolean {
  if (/codex/i.test(oauthName ?? "") || /^\s*codex/i.test(clientName ?? "")) return false;
  return normalizeMcpClient(clientName, "", "cloud").mcpClient === "chatgpt" || normalizeCloudApp(oauthName) === "ChatGPT";
}

/** SWITCH.1 — "off" turns both directions off; anything else leaves them on. */
export const chatGptFilesEnabled = (env: Pick<Env, "CHATGPT_FILES">): boolean => env.CHATGPT_FILES !== "off";

// ─── what ChatGPT lists ─────────────────────────────────────────────────────

export const FILE_PARAM = "file";
export const FILE_PARAM_TOOLS: ReadonlySet<string> = new Set(["send_message", "manage_scheduled_messages"]);

/** ATTACH.1 — exactly the shape OpenAI requires: four declared properties, only download_url and file_id required. */
const openAiFileSchema = z.object({
  download_url: z.string().describe("Filled in by ChatGPT"),
  file_id: z.string().describe("Filled in by ChatGPT"),
  mime_type: z.string().optional().describe("Filled in by ChatGPT"),
  file_name: z.string().optional().describe("Filled in by ChatGPT"),
});

const LINK_SENTENCE =
  "The file comes back as download_url, a private link that works for 1 hour and up to 3 downloads, with its metadata. Give the user that link so they can open or save the file.";

/** ATTACH.1, DOWNLOAD.4 — a tool as ChatGPT lists it. */
export function toolForChatGpt(tool: ToolDefinition): ToolDefinition {
  if (FILE_PARAM_TOOLS.has(tool.name) && tool.inputSchema instanceof z.ZodObject) {
    const scheduled = tool.name === "manage_scheduled_messages";
    return {
      ...tool,
      description: `${tool.description}${scheduled ? "\n\n" : " "}To attach a file from this conversation (a PDF, document, image, audio or video, 8 MiB max), pass it as file${scheduled ? ' (mode "local", create or update)' : ""}. Do not encode it or use create_attachment_upload.`,
      inputSchema: tool.inputSchema.extend({
        [FILE_PARAM]: openAiFileSchema.optional().describe(
          `A file from this ChatGPT conversation to attach (8 MiB max). Use instead of attachment${scheduled ? '; mode "local" create or update only' : ""}`,
        ),
      }),
      _meta: { ...(tool._meta ?? {}), "openai/fileParams": [FILE_PARAM] },
    };
  }
  if (tool.name === "download_media") {
    return { ...tool, description: tool.description.replace(/^Files up to 12 MB come back as base64_data.*$/m, `${LINK_SENTENCE} Files up to 2 GB. If a file cannot be delivered the error says why.`) };
  }
  if (tool.name === "export_chat") {
    return { ...tool, description: tool.description.replace("The file comes back as base64_data with filename, mimetype and size, plus missing:", `${LINK_SENTENCE} The answer also has missing:`) };
  }
  return tool;
}

// ─── in: a ChatGPT file becomes an attachment ───────────────────────────────

export const FILE_MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", rtf: "application/rtf",
  doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
  mp3: "audio/mpeg", ogg: "audio/ogg", m4a: "audio/mp4", wav: "audio/wav", mp4: "video/mp4",
};

/** ATTACH.5 — a refusal: nothing reached WhatsApp. */
const refuse = (why: string): Error => new Error(`${why} Nothing was sent or scheduled.`);

/** ATTACH.4 — public https addresses only, never an IP, a local name or Kaption's own hosts. */
export function isFetchableFileUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 8192) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.includes(":") || /^[\d.]+$/.test(host)) return false;
  return !/(^|\.)(localhost|local|internal|home\.arpa|kaptionai\.com|kaption\.us)$/.test(host);
}

/** The body, refused as soon as it passes the limit, whatever Content-Length said. */
async function readCapped(response: Response): Promise<Uint8Array> {
  const tooBig = () => refuse("The file is larger than 8 MiB, the most Kaption can attach.");
  if (Number(response.headers.get("Content-Length") ?? 0) > FILE_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw tooBig();
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > FILE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  if (!size) throw refuse("The file from ChatGPT is empty.");
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

async function fetchFile(start: string): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let url = start;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isFetchableFileUrl(url)) throw refuse("The file's address is not one Kaption can read.");
      const response = await fetch(url, { redirect: "manual", signal });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("Location") : null;
      if (location) {
        await response.body?.cancel().catch(() => undefined);
        url = new URL(location, url).href;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw refuse("ChatGPT's link to the file did not work (it may have expired). Attach the file again in the chat and retry.");
      }
      return { bytes: await readCapped(response), contentType: response.headers.get("Content-Type") };
    }
  } catch (error) {
    if (error instanceof Error && error.message.endsWith("Nothing was sent or scheduled.")) throw error;
    // The raw error can carry the file's address: never passed on.
  }
  throw refuse("Kaption could not read the file from ChatGPT. Try again.");
}

const cleanMime = (value: unknown): string | null => {
  const mime = typeof value === "string" ? value.split(";")[0].trim().toLowerCase() : "";
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) && mime !== "application/octet-stream" && mime !== "binary/octet-stream" ? mime : null;
};

/** ATTACH.3 — a name and type the extension takes, from what ChatGPT gave or left out. */
export function fileNameAndMime(name: unknown, mime: unknown, contentType: string | null): { name: string; mime: string } {
  const base = (typeof name === "string" ? name : "").replace(/[\\/\u0000-\u001f\u007f-\u009f]/g, "_").trim();
  const ext = /\.([a-z0-9]{1,8})$/i.exec(base)?.[1].toLowerCase() ?? "";
  const type = cleanMime(mime) ?? MIME_BY_EXT[ext] ?? cleanMime(contentType) ?? "application/octet-stream";
  const wanted = ext || Object.keys(MIME_BY_EXT).find((key) => MIME_BY_EXT[key] === type) || "";
  const stem = (ext ? base.slice(0, -(ext.length + 1)) : base) || "file";
  const suffix = wanted ? `.${wanted}` : "";
  // 200 UTF-16 units at most with the extension, never cutting an emoji in half.
  return { name: `${stem.slice(0, 190).replace(/[\ud800-\udbff]$/, "")}${suffix}`, mime: type };
}

export function bytesToBase64(bytes: Uint8Array): string {
  const step = 3 * 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + step))));
  return parts.join("");
}

/** ATTACH.2-5 — the call's `file` read and put in as the inline attachment; a call without one is returned as it is. */
export async function withChatGptFile(tool: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!FILE_PARAM_TOOLS.has(tool) || params[FILE_PARAM] === undefined) return params;
  const { [FILE_PARAM]: file, ...rest } = params;
  if (rest.attachment !== undefined) throw refuse("Pass either file or attachment, not both.");
  if (tool === "manage_scheduled_messages") {
    if (rest.action !== "create" && rest.action !== "update") throw refuse("A file can only be attached with action create or update.");
    if (rest.mode !== "local") {
      throw refuse('Messages from Kaption\'s own number are text only. To schedule a file, use mode "local", which sends from the user\'s own number.');
    }
  }
  const given = file as { download_url?: unknown; mime_type?: unknown; file_name?: unknown };
  const { bytes, contentType } = await fetchFile(String(given.download_url ?? ""));
  const { name, mime } = fileNameAndMime(given.file_name, given.mime_type, contentType);
  if (mime === "application/pdf" && !new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).includes("%PDF-")) {
    throw refuse("What ChatGPT passed is not a readable PDF. Attach the file again in the chat and retry.");
  }
  return { ...rest, attachment: { name, mime, size: bytes.length, dataB64: bytesToBase64(bytes) } };
}

// ─── out: base64_data becomes a link ────────────────────────────────────────

const LINK_NOTE = "Give the user download_url as a link. It works for 1 hour and up to 3 downloads.";

/**
 * DOWNLOAD.1-3 — a file answer without its bytes: a private link instead. An answer that already is a link only gains
 * the note. When no link can be made (links off, rate limit, storage), the answer stays as it was.
 */
export async function linkInsteadOfBytes(env: Env, accountRef: string, result: unknown): Promise<unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const answer = result as Record<string, unknown>;
  if (typeof answer.download_url === "string") return { ...answer, note: LINK_NOTE };
  if (typeof answer.base64_data !== "string" || !answer.base64_data) return result;
  try {
    const raw = atob(answer.base64_data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const link = await createLinkFromBytes(env, accountRef, bytes, { filename: answer.filename, mimetype: answer.mimetype });
    if (!link) return result;
    const { base64_data: _bytes, ...meta } = answer;
    return { ...meta, size: bytes.length, delivery: "link", ...link, note: LINK_NOTE };
  } catch {
    console.error("[chatgpt-files] no link made; answered inline");
    return result;
  }
}
