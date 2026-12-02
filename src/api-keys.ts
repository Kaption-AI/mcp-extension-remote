/**
 * api-mode (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — per-account API keys for calling Kaption's
 * tools over plain HTTPS, without Claude or ChatGPT.
 *
 * One ApiKeys Durable Object per account (`keys:<accountRef>`) holds that account's keys (only a hash of each secret),
 * their rate windows and the audit log of their calls (api-mode.STORE.1). This file is the logic, over a small storage
 * interface, so tests run it on a Map; api-keys-do.ts wraps it as the Durable Object.
 *
 * A key reads `kak_<keyId>_<secret>`: the key id (public, names the key in lists and logs) and a 256-bit secret.
 * KV maps the key id to its account (OAUTH_KV `apikey:<keyId>`), so a call finds the right object; the object is the
 * only authority on whether the key is valid (api-mode.REVOKE.2: revoking is immediate even while KV still lists it).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** api-mode.EXPIRY.1 — the lifetimes a key can be created with. */
export const EXPIRY_CHOICES = {
  "1h": HOUR,
  "24h": DAY,
  "7d": 7 * DAY,
  "30d": 30 * DAY,
  "90d": 90 * DAY,
} as const;
export type ExpiryChoice = keyof typeof EXPIRY_CHOICES | "never";
/** api-mode.EXPIRY.2 — what a key gets when the request names no lifetime. Never "never" (EXPIRY.3). */
export const DEFAULT_EXPIRY: keyof typeof EXPIRY_CHOICES = "7d";

export const API_KEY_LIMITS = {
  /** api-mode.KEYS.6 */
  activeKeysPerAccount: 10,
  /** api-mode.IP.1 */
  ipEntriesPerKey: 10,
  /** api-mode.KEYS.7 */
  nameMaxLength: 60,
  /** api-mode.LIMITS.1 */
  perMinute: 60,
  perHour: 1000,
  /** api-mode.AUDIT.2 */
  auditRetentionMs: 30 * DAY,
  auditMaxEntries: 5000,
  /** api-mode.REVOKE.4 — revoked and expired keys stay listed this long, then are deleted. */
  tombstoneMs: 30 * DAY,
} as const;

/** api-mode.SCOPES.1 — what a key may do. Only "read" can be created in the first slice (SCOPES.5). */
export type Scope = "read" | "send" | "manage";
export const CREATABLE_SCOPES: ReadonlySet<Scope> = new Set(["read"]);

/** api-mode.CALL.6 — the tools API mode serves in the first slice (all read-only). */
export const API_TOOLS: ReadonlySet<string> = new Set(["get_analytics", "list_communities"]);

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** SHA-256 of the secret, hex (api-mode.KEYS.3). */
  hash: string;
  scopes: Scope[];
  /** Optional narrower list of tools (api-mode.SCOPES.3). Empty: every tool the scopes allow. */
  tools: string[];
  /** Normalized IPs/CIDRs (api-mode.IP.1). Empty: any address. */
  ips: string[];
  createdAt: number;
  /** null = permanent (api-mode.EXPIRY.3). */
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
  calls: number;
}

/** What a list shows: never the hash or secret (api-mode.LIST.1). */
export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: Scope[];
  tools: string[];
  ips: string[];
  createdAt: number;
  expiresAt: number | null;
  permanent: boolean;
  status: "active" | "expired" | "revoked";
  revokedAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
  calls: number;
}

export interface AuditEntry {
  at: number;
  keyId: string;
  tool: string;
  outcome: string;
  ip: string;
  ms: number;
}

export interface CreateInput {
  name?: unknown;
  scopes?: unknown;
  tools?: unknown;
  ips?: unknown;
  expires?: unknown;
  confirm_permanent?: unknown;
}

export type CreateAnswer =
  | { ok: true; key: ApiKeyView; secret: string }
  | { ok: false; status: number; code: string; detail: string };

export type AuthorizeAnswer =
  | { ok: true; keyId: string }
  | { ok: false; status: 401 | 403 | 429; code: string; detail: string; retryAfter?: number };

/** Storage the keys use (Durable Object storage, or a Map in tests). */
export interface KeyStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  /** Keys with this prefix, in key order (reverse: newest first for time-ordered keys). */
  list<T>(options: { prefix: string; reverse?: boolean; limit?: number }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
}

// ─── Tokens ─────────────────────────────────────────────────────────

const TOKEN_RE = /^kak_([A-Za-z0-9]{16})_([A-Za-z0-9_-]{43})$/;

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** A fresh key id (16 random alphanumerics) and secret (32 random bytes, base64url). api-mode.KEYS.2 */
export function newToken(): { id: string; secret: string; token: string } {
  const idBytes = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(idBytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("");
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { id, secret, token: `kak_${id}_${secret}` };
}

/** The key id and secret of a well-formed token, else null. */
export function parseToken(token: unknown): { id: string; secret: string } | null {
  if (typeof token !== "string") return null;
  const m = TOKEN_RE.exec(token);
  return m ? { id: m[1], secret: m[2] } : null;
}

/** api-mode.KEYS.3 — SHA-256 of the secret, hex. The secret is 256 random bits, so a fast hash is enough. */
export async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two equal-length hex strings. */
export function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ─── IP allowlists (api-mode.IP) ────────────────────────────────────

/** An IPv4 or IPv6 address as a bigint and its width, or null. */
function ipValue(ip: string): { value: bigint; bits: 32 | 128 } | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    if (parts.some((p) => p > 255)) return null;
    return { value: parts.reduce((acc, p) => (acc << 8n) | BigInt(p), 0n), bits: 32 };
  }
  if (!ip.includes(":") || !/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  // An IPv4-mapped tail (::ffff:1.2.3.4) is read as the IPv4 address it carries.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return ipValue(mapped[1]);
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return { value: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n), bits: 128 };
}

function formatIp(value: bigint, bits: 32 | 128): string {
  if (bits === 32) return [24n, 16n, 8n, 0n].map((s) => String((value >> s) & 255n)).join(".");
  const groups: string[] = [];
  for (let s = 112n; s >= 0n; s -= 16n) groups.push(((value >> s) & 0xffffn).toString(16));
  return groups.join(":");
}

/** api-mode.IP.1 — an IP or CIDR, normalized (network address + prefix), or null when invalid. */
export function normalizeCidr(entry: unknown): string | null {
  if (typeof entry !== "string") return null;
  const [addr, prefixText, extra] = entry.trim().split("/");
  if (extra !== undefined || !addr) return null;
  const ip = ipValue(addr);
  if (!ip) return null;
  const prefix = prefixText === undefined ? ip.bits : /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : NaN;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > ip.bits) return null;
  // api-mode.IP.5 — a whole-internet range is not a binding.
  if (prefix === 0) return null;
  const shift = BigInt(ip.bits - prefix);
  const network = (ip.value >> shift) << shift;
  return `${formatIp(network, ip.bits)}/${prefix}`;
}

/** api-mode.IP.2 — is this address inside one of the key's entries. An empty list allows any address. */
export function ipAllowed(ip: string, entries: string[]): boolean {
  if (entries.length === 0) return true;
  const addr = ipValue(ip);
  if (!addr) return false;
  return entries.some((entry) => {
    const [net, prefixText] = entry.split("/");
    const n = ipValue(net);
    if (!n || n.bits !== addr.bits) return false;
    const shift = BigInt(n.bits - Number(prefixText));
    return addr.value >> shift === n.value >> shift;
  });
}

// ─── Scopes (api-mode.SCOPES) ───────────────────────────────────────

/** api-mode.SCOPES.2 — the scope a tool needs. Unknown or write tools need more than read. */
export function scopeFor(tool: string, readOnly: (tool: string) => boolean): Scope {
  if (readOnly(tool)) return "read";
  if (tool === "send_message" || tool === "manage_scheduled_messages") return "send";
  return "manage";
}

// ─── The keys of one account ────────────────────────────────────────

interface Window {
  count: number;
  start: number;
}

const KEY_PREFIX = "key:";
/** api-mode.AUDIT.1 — one storage entry per audited call: `audit:<15-digit ms>:<random>`, so keys sort by time. */
const AUDIT_PREFIX = "audit:";
const auditKey = (at: number) => `${AUDIT_PREFIX}${String(at).padStart(15, "0")}:${crypto.randomUUID().slice(0, 8)}`;

function view(rec: ApiKeyRecord, now: number): ApiKeyView {
  const status = rec.revokedAt !== null ? "revoked" : rec.expiresAt !== null && rec.expiresAt <= now ? "expired" : "active";
  return {
    id: rec.id,
    name: rec.name,
    prefix: `kak_${rec.id}_…`,
    scopes: rec.scopes,
    tools: rec.tools,
    ips: rec.ips,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    permanent: rec.expiresAt === null,
    status,
    revokedAt: rec.revokedAt,
    lastUsedAt: rec.lastUsedAt,
    lastIp: rec.lastIp,
    calls: rec.calls,
  };
}

function bad(code: string, detail: string, status = 400): CreateAnswer {
  return { ok: false, status, code, detail };
}

export class ApiKeysCore {
  /** One request at a time (the runtime's input gates do not cover awaits on storage). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: KeyStorage,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async ids(): Promise<string[]> {
    return (await this.storage.get<string[]>("ids")) ?? [];
  }

  private async record(id: string): Promise<ApiKeyRecord | undefined> {
    return this.storage.get<ApiKeyRecord>(KEY_PREFIX + id);
  }

  /**
   * api-mode.KEYS.1-7, EXPIRY.1-4, SCOPES.1-5, IP.1-5 — a new key. The secret is in this answer and nowhere else.
   * `isToolName` says whether a name in `tools` is a tool the relay knows.
   */
  create(input: CreateInput, isToolName: (name: string) => boolean): Promise<CreateAnswer> {
    return this.serial(async () => {
      const now = this.now();
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > API_KEY_LIMITS.nameMaxLength) {
        return bad("invalid_name", `Give the key a name of 1-${API_KEY_LIMITS.nameMaxLength} characters.`);
      }

      // api-mode.EXPIRY.2-3 — no lifetime named: the default (temporary). Permanent only when asked for and confirmed.
      const expires = input.expires === undefined || input.expires === null || input.expires === "" ? DEFAULT_EXPIRY : input.expires;
      let expiresAt: number | null;
      if (expires === "never") {
        if (input.confirm_permanent !== true) {
          return bad("permanent_not_confirmed", 'A key that never expires needs "confirm_permanent": true.');
        }
        expiresAt = null;
      } else if (typeof expires === "string" && expires in EXPIRY_CHOICES) {
        expiresAt = now + EXPIRY_CHOICES[expires as keyof typeof EXPIRY_CHOICES];
      } else {
        return bad("invalid_expiry", `expires must be one of ${Object.keys(EXPIRY_CHOICES).join(", ")} or never.`);
      }

      // api-mode.SCOPES.1, SCOPES.5 — default read; only creatable scopes.
      const scopesIn = input.scopes === undefined ? ["read"] : input.scopes;
      if (!Array.isArray(scopesIn) || scopesIn.length === 0) return bad("invalid_scopes", "scopes must be a non-empty list.");
      const scopes = [...new Set(scopesIn)] as Scope[];
      for (const s of scopes) {
        if (s !== "read" && s !== "send" && s !== "manage") return bad("invalid_scopes", `Unknown scope: ${String(s)}.`);
        if (!CREATABLE_SCOPES.has(s)) return bad("scope_unavailable", `The ${s} scope is not available yet.`);
      }

      // api-mode.SCOPES.3 — an optional narrower tool list, of known tools.
      const toolsIn = input.tools === undefined ? [] : input.tools;
      if (!Array.isArray(toolsIn)) return bad("invalid_tools", "tools must be a list of tool names.");
      const tools = [...new Set(toolsIn.map(String))];
      const unknown = tools.find((t) => !isToolName(t));
      if (unknown) return bad("invalid_tools", `Unknown tool: ${unknown}.`);

      // api-mode.IP.1, IP.5 — validated and normalized at creation; never changed afterwards (IP.4).
      const ipsIn = input.ips === undefined ? [] : input.ips;
      if (!Array.isArray(ipsIn) || ipsIn.length > API_KEY_LIMITS.ipEntriesPerKey) {
        return bad("invalid_ips", `ips must be a list of at most ${API_KEY_LIMITS.ipEntriesPerKey} IPs or CIDR ranges.`);
      }
      const ips: string[] = [];
      for (const entry of ipsIn) {
        const cidr = normalizeCidr(entry);
        if (!cidr) return bad("invalid_ips", `Not an IP address or CIDR range: ${String(entry).slice(0, 64)}.`);
        if (!ips.includes(cidr)) ips.push(cidr);
      }
      // api-mode.EXPIRY.4 — a permanent key must be bound to addresses.
      if (expiresAt === null && ips.length === 0) {
        return bad("permanent_needs_ips", "A key that never expires must be bound to at least one IP or CIDR range.");
      }

      // api-mode.KEYS.6
      const ids = await this.ids();
      let active = 0;
      for (const id of ids) {
        const rec = await this.record(id);
        if (rec && view(rec, now).status === "active") active++;
      }
      if (active >= API_KEY_LIMITS.activeKeysPerAccount) {
        return bad("too_many_keys", `An account can have at most ${API_KEY_LIMITS.activeKeysPerAccount} active keys. Revoke one first.`, 409);
      }

      const { id, secret, token } = newToken();
      const rec: ApiKeyRecord = {
        id,
        name,
        hash: await hashSecret(secret),
        scopes,
        tools,
        ips,
        createdAt: now,
        expiresAt,
        revokedAt: null,
        lastUsedAt: null,
        lastIp: null,
        calls: 0,
      };
      await this.storage.put(KEY_PREFIX + id, rec);
      await this.storage.put("ids", [...ids, id]);
      await this.scheduleCleanup(now);
      return { ok: true, key: view(rec, now), secret: token };
    });
  }

  /** api-mode.LIST.1-2 — every key of the account, newest first, without secrets or hashes. */
  list(): Promise<ApiKeyView[]> {
    return this.serial(async () => {
      const now = this.now();
      const out: ApiKeyView[] = [];
      for (const id of await this.ids()) {
        const rec = await this.record(id);
        if (rec) out.push(view(rec, now));
      }
      return out.sort((a, b) => b.createdAt - a.createdAt);
    });
  }

  /** api-mode.REVOKE.1-3 — revoke a key of this account; false when it has no such key. */
  revoke(id: string): Promise<boolean> {
    return this.serial(async () => {
      const rec = await this.record(id);
      if (!rec) return false;
      if (rec.revokedAt === null) {
        rec.revokedAt = this.now();
        await this.storage.put(KEY_PREFIX + id, rec);
      }
      return true;
    });
  }

  /**
   * api-mode.CALL.2-4, EXPIRY.5, IP.2-3, SCOPES.2-4, LIMITS.1-2 — may this token call this tool from this address.
   * Every refusal of a known key is written to the audit log (AUDIT.1); an unknown or wrong secret is not.
   */
  authorize(input: { keyId: string; secret: string; ip: string; tool: string; needs: Scope }): Promise<AuthorizeAnswer> {
    return this.serial(async () => {
      const now = this.now();
      const rec = await this.record(input.keyId);
      // api-mode.CALL.3 — one answer for unknown, wrong, revoked and expired keys: nothing tells them apart.
      const invalid: AuthorizeAnswer = { ok: false, status: 401, code: "invalid_key", detail: "The API key is missing, invalid, expired or revoked." };
      if (!rec || !sameHash(rec.hash, await hashSecret(input.secret))) return invalid;
      if (rec.revokedAt !== null || (rec.expiresAt !== null && rec.expiresAt <= now)) {
        await this.audit({ at: now, keyId: rec.id, tool: input.tool, outcome: "invalid_key", ip: input.ip, ms: 0 });
        return invalid;
      }
      if (!ipAllowed(input.ip, rec.ips)) {
        await this.audit({ at: now, keyId: rec.id, tool: input.tool, outcome: "ip_not_allowed", ip: input.ip, ms: 0 });
        return { ok: false, status: 403, code: "ip_not_allowed", detail: "This API key cannot be used from this address." };
      }
      // An empty tool is the tool list (api-mode.CALL.5): any valid key may read it.
      if (input.tool && (!rec.scopes.includes(input.needs) || (rec.tools.length > 0 && !rec.tools.includes(input.tool)))) {
        await this.audit({ at: now, keyId: rec.id, tool: input.tool, outcome: "scope_denied", ip: input.ip, ms: 0 });
        return { ok: false, status: 403, code: "scope_denied", detail: `This API key may not call ${input.tool}.` };
      }
      // api-mode.LIMITS.1 — per key, per minute and per hour.
      const minute = this.live(await this.storage.get<Window>(`rate:m:${rec.id}`), MINUTE, now);
      const hour = this.live(await this.storage.get<Window>(`rate:h:${rec.id}`), HOUR, now);
      const full =
        (minute && minute.count >= API_KEY_LIMITS.perMinute && { w: minute, ms: MINUTE }) ||
        (hour && hour.count >= API_KEY_LIMITS.perHour && { w: hour, ms: HOUR });
      if (full) {
        await this.audit({ at: now, keyId: rec.id, tool: input.tool, outcome: "rate_limited", ip: input.ip, ms: 0 });
        const retryAfter = Math.max(1, Math.ceil((full.w.start + full.ms - now) / 1000));
        return { ok: false, status: 429, code: "rate_limited", detail: "Too many calls with this API key. Try again later.", retryAfter };
      }
      await this.storage.put(`rate:m:${rec.id}`, minute ? { count: minute.count + 1, start: minute.start } : { count: 1, start: now });
      await this.storage.put(`rate:h:${rec.id}`, hour ? { count: hour.count + 1, start: hour.start } : { count: 1, start: now });
      rec.lastUsedAt = now;
      rec.lastIp = input.ip;
      rec.calls += 1;
      await this.storage.put(KEY_PREFIX + rec.id, rec);
      return { ok: true, keyId: rec.id };
    });
  }

  /** api-mode.AUDIT.1 — the call's outcome, once it has run. */
  finish(entry: AuditEntry): Promise<void> {
    return this.serial(() => this.audit(entry));
  }

  /** api-mode.AUDIT.3 — the audit log, newest first (optionally one key's). */
  auditLog(keyId?: string, limit = 200): Promise<AuditEntry[]> {
    return this.serial(async () => {
      const all = await this.storage.list<AuditEntry>({ prefix: AUDIT_PREFIX, reverse: true, limit: API_KEY_LIMITS.auditMaxEntries });
      return [...all.values()].filter((e) => !keyId || e.keyId === keyId).slice(0, limit);
    });
  }

  /** api-mode.AUDIT.2, REVOKE.4 — drop old audit entries and long-dead keys. */
  expire(): Promise<void> {
    return this.serial(async () => {
      const now = this.now();
      // api-mode.AUDIT.2 — older than the retention, or past the newest auditMaxEntries: deleted.
      const all = [...(await this.storage.list<AuditEntry>({ prefix: AUDIT_PREFIX, reverse: true })).entries()];
      let kept = 0;
      for (const [key, entry] of all) {
        if (kept < API_KEY_LIMITS.auditMaxEntries && now - entry.at < API_KEY_LIMITS.auditRetentionMs) kept++;
        else await this.storage.delete(key);
      }
      const keep: string[] = [];
      for (const id of await this.ids()) {
        const rec = await this.record(id);
        if (!rec) continue;
        const deadSince = rec.revokedAt ?? (rec.expiresAt !== null && rec.expiresAt <= now ? rec.expiresAt : null);
        if (deadSince !== null && now - deadSince >= API_KEY_LIMITS.tombstoneMs) {
          await this.storage.delete(KEY_PREFIX + id);
          await this.storage.delete(`rate:m:${id}`);
          await this.storage.delete(`rate:h:${id}`);
        } else {
          keep.push(id);
        }
      }
      await this.storage.put("ids", keep);
      if (keep.length === 0 && kept === 0) {
        await this.storage.deleteAll();
        return;
      }
      await this.scheduleCleanup(now);
    });
  }

  private live(w: Window | undefined, windowMs: number, now: number): Window | undefined {
    return w && now - w.start >= 0 && now - w.start < windowMs ? w : undefined;
  }

  private async audit(entry: AuditEntry): Promise<void> {
    await this.storage.put(auditKey(entry.at), entry);
    await this.scheduleCleanup(entry.at);
  }

  private async scheduleCleanup(now: number): Promise<void> {
    await this.storage.setAlarm(now + DAY);
  }
}
