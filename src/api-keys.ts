/**
 * api-mode (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — API apps: OAuth clients of one Kaption account
 * that call the MCP's tools over HTTPS with short, key-bound access tokens.
 *
 * One ApiKeys Durable Object per account (`keys:<accountRef>`) holds that account's apps (public JWKs and thumbprints,
 * or a SHA-256 of a client secret), the API access switch, live access-token hashes with their cnf.jkt, the assertion
 * and DPoP jti replay caches, rate windows and the audit log (api-mode.STORE.1). The same class, under the name
 * `apireq:<id>`, holds one pending app request (an approval link) so it is approved at most once (api-mode.LINK.3).
 *
 * This file is the logic over a small storage interface, so tests run it on a Map; api-keys-do.ts wraps it as the
 * Durable Object. KV only maps a client id or a token-hash prefix to its account (api-mode.STORE.2); this object alone
 * decides whether an app or a token is valid.
 */
import {
  b64url,
  checkPublicJwk,
  constantTimeEqual,
  pemToPublicJwk,
  sha256Hex,
  verifyClientAssertion,
  verifyDpopProof,
  jwkThumbprint,
  DPOP_WINDOW_S,
  type PublicJwk,
} from "./api-crypto";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** api-mode.EXPIRY.1 — how long an app's access lasts. */
export const LIFETIMES = {
  "1h": HOUR,
  "24h": DAY,
  "7d": 7 * DAY,
  "30d": 30 * DAY,
  "90d": 90 * DAY,
} as const;
export type Lifetime = keyof typeof LIFETIMES | "never";
/** api-mode.EXPIRY.2 — the lifetime when neither the link nor the user names one (never "never"). */
export const DEFAULT_LIFETIME: keyof typeof LIFETIMES = "30d";

/** api-mode.SESSION.1 — how long each access token lasts. */
export const SESSIONS = { "5m": 5 * MINUTE, "15m": 15 * MINUTE, "60m": 60 * MINUTE } as const;
export type Session = keyof typeof SESSIONS;
export const DEFAULT_SESSION: Session = "15m";

export const API_LIMITS = {
  /** api-mode.APP.7 */
  activeAppsPerAccount: 10,
  /** api-mode.IP.1 */
  ipEntriesPerApp: 10,
  /** api-mode.APP.1 */
  nameMaxLength: 60,
  /** api-mode.TOKEN.12 */
  tokensPerMinute: 30,
  /** api-mode.LIMITS.1 */
  perMinute: 60,
  perHour: 1000,
  /** api-mode.AUDIT.2 */
  auditRetentionMs: 30 * DAY,
  auditMaxEntries: 5000,
  /** api-mode.REVOKE.4 — revoked and expired apps stay listed this long, then are deleted. */
  tombstoneMs: 30 * DAY,
  /** api-mode.LINK.3 — an app request lasts 15 minutes. */
  requestTtlMs: 15 * MINUTE,
  /** A decided request stays readable (poll) this long after it was made, then is deleted. */
  requestKeepMs: HOUR,
  /** An approval in progress holds the request this long (then it can be tried again). */
  requestClaimMs: 30_000,
} as const;

/** api-mode.SCOPES.1 — what an app may do. */
export type Scope = "read" | "send" | "manage";
const SCOPES: readonly Scope[] = ["read", "send", "manage"];
/** api-mode.APP.1 — where an app works. */
export type Where = "cloud" | "local" | "both";
const WHERES: readonly Where[] = ["cloud", "local", "both"];

/** api-mode.SCOPES.2 — the tools that send (need `send`); every other change needs `manage`. */
export const SEND_TOOLS: ReadonlySet<string> = new Set(["send_message", "manage_scheduled_messages", "manage_status"]);

/** api-mode.SCOPES.2 — the scope a tool needs, from its own read-only annotation. */
export function scopeFor(tool: string, readOnly: (tool: string) => boolean): Scope {
  if (readOnly(tool)) return "read";
  if (SEND_TOOLS.has(tool)) return "send";
  return "manage";
}

export interface AppRecord {
  clientId: string;
  name: string;
  /** api-mode.APP.2 */
  kind: "public_key" | "secret";
  /** api-mode.APP.3 — the public key and its RFC 7638 thumbprint (public-key apps). */
  jwk: PublicJwk | null;
  jkt: string | null;
  /** api-mode.APP.4 — SHA-256 of the client secret, hex (secret apps). */
  secretHash: string | null;
  scopes: Scope[];
  /** api-mode.SCOPES.3 — empty: every tool the scopes allow. */
  tools: string[];
  /** api-mode.IP.1 — normalized; empty: any address. */
  ips: string[];
  where: Where;
  createdAt: number;
  /** null = never expires (api-mode.EXPIRY.3). */
  expiresAt: number | null;
  sessionMs: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
  calls: number;
  /** api-mode.LIST.2 — calls in `month` (YYYY-MM, UTC). */
  month: string;
  monthCalls: number;
  /** How the app was made: by hand in Kaption, from an MCP link, or from a program's request. */
  origin: "manual" | "mcp" | "program";
}

export type AppStatus = "active" | "expired" | "revoked" | "paused";

/** api-mode.LIST.1 — what a list shows: never a secret, its hash, a private key or a token. */
export interface AppView {
  clientId: string;
  name: string;
  credential: "public_key" | "secret";
  keyThumbprint: string | null;
  scopes: Scope[];
  tools: string[];
  ips: string[];
  where: Where;
  createdAt: number;
  expiresAt: number | null;
  neverExpires: boolean;
  sessionMinutes: number;
  status: AppStatus;
  revokedAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
  calls: number;
  callsThisMonth: number;
  origin: AppRecord["origin"];
}

export interface AuditEntry {
  at: number;
  clientId: string;
  /** The tool, or "token" for a token request. */
  tool: string;
  outcome: string;
  ip: string;
  ms: number;
}

interface TokenRecord {
  clientId: string;
  scopes: Scope[];
  /** api-mode.TOKEN.6 — the DPoP key's thumbprint (cnf.jkt); null only under TOKEN.7. */
  jkt: string | null;
  exp: number;
  ip: string;
  at: number;
}

/** Storage the apps use (Durable Object storage, or a Map in tests). */
export interface KeyStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  /** Keys with this prefix, in key order (reverse: newest first for time-ordered keys). */
  list<T>(options: { prefix: string; reverse?: boolean; limit?: number }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

export type Failure = { ok: false; status: number; code: string; detail: string };
const fail = (code: string, detail: string, status = 400): Failure => ({ ok: false, status, code, detail });

// ─── Identifiers and secrets ────────────────────────────────────────

const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Random characters from an alphabet, without modulo bias. */
function randomChars(alphabet: string, n: number): string {
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < limit && out.length < n) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

/** api-mode.APP.6 — `kapp_<16 letters and digits>`. */
export const CLIENT_ID_RE = /^kapp_[A-Za-z0-9]{16}$/;
export const newClientId = () => `kapp_${randomChars(ALNUM, 16)}`;

/**
 * api-mode.APP.4 — a secret app's client secret: phase 1's key format, `kak_<the client id's 16 characters>_<43-char
 * base64url of 256 random bits>`. Only its SHA-256 is stored.
 */
export const CLIENT_SECRET_RE = /^kak_[A-Za-z0-9]{16}_[A-Za-z0-9_-]{43}$/;
export function newClientSecret(clientId: string): string {
  return `kak_${clientId.slice(5)}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** api-mode.TOKEN.9 — an access token: 256 random bits, opaque (`kat_` only so secret scanners recognize it). */
export const ACCESS_TOKEN_RE = /^kat_[A-Za-z0-9_-]{43}$/;
export const newAccessToken = () => `kat_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;

/** api-mode.LINK.3 — a request id: 128 random bits, base64url. */
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const newRequestId = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

/** api-mode.LINK.1 — an 8-character match code like ABCD-2345 (no 0/O, 1/I). */
const MATCH_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newMatchCode(): string {
  const raw = randomChars(MATCH_ALPHABET, 8);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

// ─── IP bindings (api-mode.IP) ──────────────────────────────────────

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

/** api-mode.IP.2 — is this address inside one of the app's entries. An empty list allows any address. */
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

// ─── Settings (shared by create, request and approve) ───────────────

export interface Settings {
  name: string;
  scopes: Scope[];
  tools: string[];
  ips: string[];
  where: Where;
  lifetime: Lifetime;
  session: Session;
}

const lifetimeMs = (l: Lifetime) => (l === "never" ? Infinity : LIFETIMES[l]);

function parseName(v: unknown): string | Failure {
  const name = typeof v === "string" ? v.trim() : "";
  if (!name || name.length > API_LIMITS.nameMaxLength) return fail("invalid_name", `Give the app a name of 1-${API_LIMITS.nameMaxLength} characters.`);
  return name;
}

function parseLifetime(v: unknown, fallback: Lifetime): Lifetime | Failure {
  if (v === undefined || v === null || v === "") return fallback;
  if (v === "never" || (typeof v === "string" && v in LIFETIMES)) return v as Lifetime;
  return fail("invalid_lifetime", `lifetime must be one of ${Object.keys(LIFETIMES).join(", ")} or never.`);
}

function parseSession(v: unknown, fallback: Session): Session | Failure {
  if (v === undefined || v === null || v === "") return fallback;
  const key = typeof v === "number" ? `${v}m` : v;
  if (typeof key === "string" && key in SESSIONS) return key as Session;
  return fail("invalid_session", "session must be 5m, 15m or 60m.");
}

function parseScopes(v: unknown, fallback: Scope[]): Scope[] | Failure {
  if (v === undefined || v === null) return fallback;
  const list = typeof v === "string" ? v.split(/[\s,]+/).filter(Boolean) : v;
  if (!Array.isArray(list) || list.length === 0) return fail("invalid_scopes", "scopes must be a non-empty list of read, send, manage.");
  const scopes = [...new Set(list)] as Scope[];
  const unknown = scopes.find((s) => !SCOPES.includes(s));
  // api-mode.SCOPES.6, SCOPES.9 — the object accepts every scope; the routes refuse send and manage for accounts outside
  // API_MODE_WRITE_PHONES (api-mode.ts beyondAvailable), and calls check it again (authorizeCall writeOn).
  if (unknown !== undefined) return fail("invalid_scopes", `Unknown scope: ${String(unknown).slice(0, 32)}.`);
  return SCOPES.filter((s) => scopes.includes(s));
}

function parseTools(v: unknown, isToolName: (name: string) => boolean, fallback: string[]): string[] | Failure {
  if (v === undefined || v === null) return fallback;
  if (!Array.isArray(v)) return fail("invalid_tools", "tools must be a list of tool names.");
  const tools = [...new Set(v.map(String))];
  const unknown = tools.find((t) => !isToolName(t));
  if (unknown) return fail("invalid_tools", `Unknown tool: ${unknown.slice(0, 64)}.`);
  return tools;
}

function parseIps(v: unknown): string[] | Failure {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > API_LIMITS.ipEntriesPerApp) {
    return fail("invalid_ips", `ips must be a list of at most ${API_LIMITS.ipEntriesPerApp} IPs or CIDR ranges.`);
  }
  const ips: string[] = [];
  for (const entry of v) {
    const cidr = normalizeCidr(entry);
    if (!cidr) return fail("invalid_ips", `Not an IP address or CIDR range: ${String(entry).slice(0, 64)}.`);
    if (!ips.includes(cidr)) ips.push(cidr);
  }
  return ips;
}

function parseWhere(v: unknown, fallback: Where): Where | Failure {
  if (v === undefined || v === null || v === "") return fallback;
  if (WHERES.includes(v as Where)) return v as Where;
  return fail("invalid_where", "where must be cloud, local or both.");
}

const isFailure = (v: unknown): v is Failure => !!v && typeof v === "object" && (v as Failure).ok === false;

/** api-mode.EXPIRY.3-4 — "never" only on purpose (confirmed in words) and only with an IP binding. */
function checkNever(s: Settings, confirmed: unknown): Failure | null {
  if (s.lifetime !== "never") return null;
  if (confirmed !== true) return fail("never_not_confirmed", 'Access that never expires needs "confirm_never": true.');
  if (s.ips.length === 0) return fail("never_needs_ips", "Access that never expires must be bound to at least one IP address or range.");
  return null;
}

// ─── App requests (api-mode.LINK) ───────────────────────────────────

export interface RequestRecord {
  id: string;
  name: string;
  scopes: Scope[];
  tools: string[];
  lifetime: Lifetime;
  session: Session;
  where: Where;
  /** The program's public key (LINK.2), or null: the approval screen then opens the create choices (LINK.9). */
  jwk: PublicJwk | null;
  jkt: string | null;
  /** api-mode.LINK.5 — who asked: an assistant through the MCP, or a program on a computer. */
  origin: "mcp" | "program";
  /** api-mode.LINK.4 — a request made by the MCP tool can be approved only by this account. */
  boundAccount: string | null;
  matchCode: string;
  createdAt: number;
  expiresAt: number;
  state: "pending" | "approved" | "denied";
  clientId: string | null;
  claimedUntil: number | null;
}

export type RequestStatus = "pending" | "approved" | "denied" | "expired";
export const requestStatus = (r: RequestRecord, now: number): RequestStatus =>
  r.state === "pending" && now >= r.expiresAt ? "expired" : r.state;

/**
 * api-mode.LINK.1-3 — a new request from a program's body (POST /api/v1/app-requests) or the MCP tool's arguments.
 * A program must send its public key; the MCP tool may leave it out (LINK.9).
 */
export async function buildRequest(
  input: Record<string, unknown>,
  opts: { origin: "mcp" | "program"; boundAccount: string | null; isToolName: (name: string) => boolean; now: number },
): Promise<RequestRecord | Failure> {
  const name = parseName(input.name);
  if (isFailure(name)) return name;
  const scopes = parseScopes(input.scopes, ["read"]);
  if (isFailure(scopes)) return scopes;
  const tools = parseTools(input.tools, opts.isToolName, []);
  if (isFailure(tools)) return tools;
  const lifetime = parseLifetime(input.lifetime, DEFAULT_LIFETIME);
  if (isFailure(lifetime)) return lifetime;
  const session = parseSession(input.session, DEFAULT_SESSION);
  if (isFailure(session)) return session;
  const where = parseWhere(input.where, "both");
  if (isFailure(where)) return where;
  let jwk: PublicJwk | null = null;
  const key = input.public_key;
  if (key !== undefined && key !== null) {
    const checked = typeof key === "string" ? await pemToPublicJwk(key) : checkPublicJwk(key);
    if (!checked.ok) return fail(checked.code === "private_key" ? "private_key_refused" : "invalid_public_key", checked.detail);
    jwk = checked.jwk;
  } else if (opts.origin === "program") {
    return fail("invalid_public_key", "Send the app's public key (an ES256 or Ed25519 JWK) as public_key.");
  }
  return {
    id: newRequestId(),
    name,
    scopes,
    tools,
    lifetime,
    session,
    where,
    jwk,
    jkt: jwk ? await jwkThumbprint(jwk) : null,
    origin: opts.origin,
    boundAccount: opts.boundAccount,
    matchCode: newMatchCode(),
    createdAt: opts.now,
    expiresAt: opts.now + API_LIMITS.requestTtlMs,
    state: "pending",
    clientId: null,
    claimedUntil: null,
  };
}

// ─── Answers ────────────────────────────────────────────────────────

export type CreateAnswer = { ok: true; app: AppView; clientSecret: string | null } | Failure;

export interface MintInput {
  clientId: string;
  assertion: string | null;
  secret: string | null;
  dpop: string | null;
  /** The token endpoint's URL as called (htu) and the URLs an assertion may name as aud. */
  url: string;
  audiences: string[];
  ip: string;
  scope: string | null;
  flagOn: boolean;
  nonces: string[] | null;
}

/** RFC 6749 §5.2 errors (and this endpoint's own 403/429 codes, api-mode.SWITCH.1, api-mode.FLAG.2, api-mode.IP.3, api-mode.TOKEN.12). */
export type MintAnswer =
  | { ok: true; accessToken: string; tokenHash: string; tokenType: "DPoP" | "Bearer"; expiresIn: number; scope: string }
  | { ok: false; status: number; error: string; description: string; retryAfter?: number };

export interface CallInput {
  tokenHash: string;
  /** base64url(SHA-256(access token)) for the proof's ath. */
  ath: string;
  scheme: "DPoP" | "Bearer";
  dpop: string | null;
  method: string;
  url: string;
  ip: string;
  /** "" = the tool list (no scope, rate or count). */
  tool: string;
  needs: Scope;
  flagOn: boolean;
  /** api-mode.SCOPES.9 — false: the account may only read through API apps (send and manage are refused). */
  writeOn?: boolean;
  nonces: string[] | null;
}

export type CallAnswer =
  | { ok: true; clientId: string; name: string; scopes: Scope[]; tools: string[] }
  | { ok: false; status: number; code: string; detail: string; retryAfter?: number; dpopError?: string };

interface Window {
  count: number;
  start: number;
}

const APP_PREFIX = "app:";
const TOKEN_PREFIX = "tok:";
const JTI_PREFIX = "jti:";
const RATE_PREFIX = "rate:";
const ACCESS_KEY = "access";
const REQUEST_KEY = "request";
/**
 * api-mode.AUDIT.1 — one storage entry per audited event: `audit:<15-digit ms>:<6-digit sequence>:<random>`, so keys
 * sort by time and, within one millisecond, in the order they were written.
 */
const AUDIT_PREFIX = "audit:";
let auditSeq = 0;
const auditKey = (at: number) =>
  `${AUDIT_PREFIX}${String(at).padStart(15, "0")}:${String((auditSeq = (auditSeq + 1) % 1_000_000)).padStart(6, "0")}:${crypto.randomUUID().slice(0, 8)}`;
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

function appStatus(rec: AppRecord, now: number, accessOn: boolean): AppStatus {
  if (rec.revokedAt !== null) return "revoked";
  if (rec.expiresAt !== null && rec.expiresAt <= now) return "expired";
  return accessOn ? "active" : "paused";
}

function view(rec: AppRecord, now: number, accessOn: boolean): AppView {
  return {
    clientId: rec.clientId,
    name: rec.name,
    credential: rec.kind,
    keyThumbprint: rec.jkt,
    scopes: rec.scopes,
    tools: rec.tools,
    ips: rec.ips,
    where: rec.where,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    neverExpires: rec.expiresAt === null,
    sessionMinutes: rec.sessionMs / MINUTE,
    status: appStatus(rec, now, accessOn),
    revokedAt: rec.revokedAt,
    lastUsedAt: rec.lastUsedAt,
    lastIp: rec.lastIp,
    calls: rec.calls,
    callsThisMonth: rec.month === monthOf(now) ? rec.monthCalls : 0,
    origin: rec.origin,
  };
}

const live = (rec: AppRecord, now: number) => rec.revokedAt === null && (rec.expiresAt === null || rec.expiresAt > now);

export class ApiAppsCore {
  /** api-mode.STORE.3 — one request at a time (the runtime's input gates do not cover awaits on storage). */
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

  private async app(clientId: string): Promise<AppRecord | undefined> {
    return CLIENT_ID_RE.test(clientId) ? this.storage.get<AppRecord>(APP_PREFIX + clientId) : undefined;
  }

  private async accessOn(): Promise<boolean> {
    return (await this.storage.get<{ on: boolean }>(ACCESS_KEY))?.on === true;
  }

  // ─── The API access switch (api-mode.SWITCH) ─────────────────────

  /** api-mode.SWITCH.1 — off by default. */
  access(): Promise<{ on: boolean; changedAt: number | null }> {
    return this.serial(async () => {
      const stored = await this.storage.get<{ on: boolean; changedAt: number }>(ACCESS_KEY);
      return { on: stored?.on === true, changedAt: stored?.changedAt ?? null };
    });
  }

  /** api-mode.SWITCH.2-3 — only the management route (a click in Kaption) calls this; apps are paused, not deleted. */
  setAccess(on: boolean): Promise<{ on: boolean; changedAt: number }> {
    return this.serial(async () => {
      const value = { on: on === true, changedAt: this.now() };
      await this.storage.put(ACCESS_KEY, value);
      return value;
    });
  }

  // ─── Apps ────────────────────────────────────────────────────────

  /**
   * api-mode.CREATE.1-3, api-mode.APP.1-7, api-mode.EXPIRY.1-4, api-mode.SESSION.1, api-mode.SCOPES.1-3, api-mode.IP.1-5 — a new app made by hand in Kaption. A
   * secret app's secret is in this answer and nowhere else (APP.4).
   */
  createApp(input: Record<string, unknown>, isToolName: (name: string) => boolean): Promise<CreateAnswer> {
    return this.serial(async () => {
      const settings = this.parseSettings(input, isToolName);
      if (isFailure(settings)) return settings;
      const never = checkNever(settings, input.confirm_never);
      if (never) return never;
      const kind = input.credential === "secret" ? "secret" : input.credential === undefined || input.credential === "public_key" ? "public_key" : null;
      if (!kind) return fail("invalid_credential", "credential must be public_key or secret.");
      let jwk: PublicJwk | null = null;
      if (kind === "public_key") {
        const key = input.public_key;
        const checked = typeof key === "string" ? await pemToPublicJwk(key) : checkPublicJwk(key);
        if (!checked.ok) return fail(checked.code === "private_key" ? "private_key_refused" : "invalid_public_key", checked.detail);
        jwk = checked.jwk;
      }
      return this.insertApp(settings, { kind, jwk, origin: "manual" });
    });
  }

  private parseSettings(input: Record<string, unknown>, isToolName: (name: string) => boolean): Settings | Failure {
    const name = parseName(input.name);
    if (isFailure(name)) return name;
    const lifetime = parseLifetime(input.lifetime, DEFAULT_LIFETIME);
    if (isFailure(lifetime)) return lifetime;
    const session = parseSession(input.session, DEFAULT_SESSION);
    if (isFailure(session)) return session;
    const scopes = parseScopes(input.scopes, ["read"]);
    if (isFailure(scopes)) return scopes;
    const tools = parseTools(input.tools, isToolName, []);
    if (isFailure(tools)) return tools;
    const ips = parseIps(input.ips);
    if (isFailure(ips)) return ips;
    const where = parseWhere(input.where, "both");
    if (isFailure(where)) return where;
    return { name, lifetime, session, scopes, tools, ips, where };
  }

  /** Inside serial(): checks the switch and the active-app cap, then stores the app. */
  private async insertApp(
    s: Settings,
    cred: { kind: "public_key" | "secret"; jwk: PublicJwk | null; origin: AppRecord["origin"] },
  ): Promise<CreateAnswer> {
    const now = this.now();
    // api-mode.SWITCH.1, api-mode.LINK.8 — nothing is approved or created while API access is off.
    if (!(await this.accessOn())) return fail("api_access_off", "Turn API access on in AI Connectors › API first.", 409);
    const ids = await this.ids();
    let active = 0;
    for (const id of ids) {
      const rec = await this.app(id);
      if (rec && live(rec, now)) active++;
    }
    // api-mode.APP.7
    if (active >= API_LIMITS.activeAppsPerAccount) {
      return fail("too_many_apps", `An account can have at most ${API_LIMITS.activeAppsPerAccount} active apps. Revoke one first.`, 409);
    }
    const clientId = newClientId();
    const clientSecret = cred.kind === "secret" ? newClientSecret(clientId) : null;
    const rec: AppRecord = {
      clientId,
      name: s.name,
      kind: cred.kind,
      jwk: cred.jwk,
      jkt: cred.jwk ? await jwkThumbprint(cred.jwk) : null,
      secretHash: clientSecret ? await sha256Hex(clientSecret) : null,
      scopes: s.scopes,
      tools: s.tools,
      ips: s.ips,
      where: s.where,
      createdAt: now,
      expiresAt: s.lifetime === "never" ? null : now + LIFETIMES[s.lifetime],
      sessionMs: SESSIONS[s.session],
      revokedAt: null,
      lastUsedAt: null,
      lastIp: null,
      calls: 0,
      month: monthOf(now),
      monthCalls: 0,
      origin: cred.origin,
    };
    await this.storage.put(APP_PREFIX + clientId, rec);
    await this.storage.put("ids", [...ids, clientId]);
    await this.scheduleCleanup(now);
    return { ok: true, app: view(rec, now, true), clientSecret };
  }

  /**
   * api-mode.LINK.6-7, api-mode.APP.8 — the app an approved request becomes. The approval may shorten the lifetime and session,
   * drop scopes and tools, add an IP binding and choose where it works, never widen any of them.
   */
  approveRequest(request: RequestRecord, narrowing: Record<string, unknown>, isToolName: (name: string) => boolean): Promise<CreateAnswer> {
    return this.serial(async () => {
      // api-mode.LINK.9 — a request without a public key is completed through the create choices, not approved here.
      if (!request.jwk) return fail("needs_credential", "This request has no public key: create the app with a key pair or secret instead.", 409);
      const lifetime = parseLifetime(narrowing.lifetime, request.lifetime);
      if (isFailure(lifetime)) return lifetime;
      const session = parseSession(narrowing.session, request.session);
      if (isFailure(session)) return session;
      const scopes = parseScopes(narrowing.scopes, request.scopes);
      if (isFailure(scopes)) return scopes;
      const tools = parseTools(narrowing.tools, isToolName, request.tools);
      if (isFailure(tools)) return tools;
      const ips = parseIps(narrowing.ips);
      if (isFailure(ips)) return ips;
      const where = parseWhere(narrowing.where, request.where);
      if (isFailure(where)) return where;
      const widened =
        lifetimeMs(lifetime) > lifetimeMs(request.lifetime) ||
        SESSIONS[session] > SESSIONS[request.session] ||
        scopes.some((s) => !request.scopes.includes(s)) ||
        (request.tools.length > 0 && (tools.length === 0 || tools.some((t) => !request.tools.includes(t)))) ||
        (request.where !== "both" && where !== request.where);
      if (widened) return fail("cannot_widen", "An approval can only narrow what the request asked for.", 400);
      const settings: Settings = { name: request.name, lifetime, session, scopes, tools, ips, where };
      const never = checkNever(settings, narrowing.confirm_never);
      if (never) return never;
      return this.insertApp(settings, { kind: "public_key", jwk: request.jwk, origin: request.origin });
    });
  }

  /** api-mode.LIST.1-2 — every app of the account, newest first, without secrets, hashes or tokens. */
  listApps(): Promise<AppView[]> {
    return this.serial(async () => {
      const now = this.now();
      const on = await this.accessOn();
      const out: AppView[] = [];
      for (const id of await this.ids()) {
        const rec = await this.app(id);
        if (rec) out.push(view(rec, now, on));
      }
      return out.sort((a, b) => b.createdAt - a.createdAt);
    });
  }

  /** api-mode.REVOKE.1-3 — revoke an app of this account (false when it has none such); its live tokens go too. */
  revokeApp(clientId: string): Promise<boolean> {
    return this.serial(async () => {
      const rec = await this.app(clientId);
      if (!rec) return false;
      if (rec.revokedAt === null) {
        rec.revokedAt = this.now();
        await this.storage.put(APP_PREFIX + clientId, rec);
      }
      // api-mode.REVOKE.2 — the app check already refuses them; the token records go as well.
      for (const [key, tok] of await this.storage.list<TokenRecord>({ prefix: TOKEN_PREFIX })) {
        if (tok.clientId === clientId) await this.storage.delete(key);
      }
      return true;
    });
  }

  // ─── The token endpoint (api-mode.TOKEN) ─────────────────────────

  /**
   * api-mode.TOKEN.2-13, api-mode.DPOP.1-3, api-mode.SESSION.1-2 — authenticate the app (assertion or secret), check the DPoP proof, the
   * flag, the switch, the address, the scope and the rate, then mint a short opaque token bound to the proof's key.
   * Every request by a known app is audited (AUDIT.1).
   */
  mintToken(input: MintInput): Promise<MintAnswer> {
    return this.serial(async () => {
      const now = this.now();
      const started = now;
      // api-mode.TOKEN.11, api-mode.SECURITY.3 — one answer for an unknown app and a failed authentication.
      const invalidClient = { ok: false as const, status: 401, error: "invalid_client", description: "Client authentication failed." };
      const rec = await this.app(input.clientId);
      if (!rec) {
        if (input.secret) await sha256Hex(input.secret); // same work as a known secret app
        return invalidClient;
      }
      const refuse = async (answer: Exclude<MintAnswer, { ok: true }>, outcome = answer.error) => {
        await this.audit({ at: now, clientId: rec.clientId, tool: "token", outcome, ip: input.ip, ms: this.now() - started });
        return answer;
      };

      // api-mode.TOKEN.2-5 — the app proves itself the way its credential allows, and only that way.
      if (rec.kind === "public_key") {
        if (!input.assertion || input.secret || !rec.jwk) return refuse(invalidClient);
        const checked = await verifyClientAssertion(input.assertion, {
          clientId: rec.clientId,
          jwk: rec.jwk,
          audiences: input.audiences,
          now: Math.floor(now / 1000),
        });
        if (!checked.ok) return refuse(invalidClient, `invalid_client:${checked.reason}`);
        // api-mode.TOKEN.5 — an assertion's jti is accepted once until its exp.
        const jtiKey = `${JTI_PREFIX}a:${rec.clientId}:${await sha256Hex(checked.jti)}`;
        if (((await this.storage.get<number>(jtiKey)) ?? 0) > now) return refuse(invalidClient, "invalid_client:replayed");
        await this.storage.put(jtiKey, checked.exp * 1000);
      } else {
        if (!input.secret || input.assertion || !rec.secretHash) return refuse(invalidClient);
        // api-mode.TOKEN.4 — checked against the fingerprint in constant time.
        if (!constantTimeEqual(await sha256Hex(input.secret), rec.secretHash)) return refuse(invalidClient);
      }
      // api-mode.EXPIRY.5, api-mode.REVOKE.2 — an expired or revoked app is refused like an unknown one.
      if (!live(rec, now)) return refuse(invalidClient, "invalid_client:not_active");
      // api-mode.APP.1 — an app that works on this computer only gets no cloud token.
      if (rec.where === "local") {
        return refuse({ ok: false, status: 400, error: "unauthorized_client", description: "This app works on this computer only (the local hub)." });
      }

      // api-mode.TOKEN.6-7 — a DPoP proof binds the token to its key; only a secret app may go without (owner 2026-12-04:
      // no IP binding required, so no-code tools such as n8n and Zapier can use it).
      let jkt: string | null = null;
      if (input.dpop) {
        const proof = await verifyDpopProof(input.dpop, { method: "POST", url: input.url, now: Math.floor(now / 1000), nonces: input.nonces });
        if (!proof.ok) return refuse({ ok: false, status: 400, error: proof.code, description: "The DPoP proof is invalid." }, `${proof.code}:${proof.reason}`);
        if (!(await this.takeDpopJti(proof.jkt, proof.jti, proof.iat))) {
          return refuse({ ok: false, status: 400, error: "invalid_dpop_proof", description: "The DPoP proof was already used." }, "invalid_dpop_proof:replayed");
        }
        jkt = proof.jkt;
      } else if (rec.kind !== "secret") {
        return refuse({ ok: false, status: 400, error: "invalid_dpop_proof", description: "Send a DPoP proof (RFC 9449) with the token request." });
      }

      // api-mode.FLAG.2, api-mode.SWITCH.1, api-mode.IP.2-3
      if (!input.flagOn) return refuse({ ok: false, status: 403, error: "api_mode_off", description: "API mode is not available for this account." });
      if (!(await this.accessOn())) return refuse({ ok: false, status: 403, error: "api_access_off", description: "API access is turned off for this account." });
      if (!ipAllowed(input.ip, rec.ips)) return refuse({ ok: false, status: 403, error: "ip_not_allowed", description: "This app cannot be used from this address." });

      // api-mode.TOKEN.10 — narrower than the app's scopes, never wider.
      let scopes = rec.scopes;
      if (input.scope !== null && input.scope.trim() !== "") {
        const asked = [...new Set(input.scope.trim().split(/\s+/))];
        if (asked.some((s) => !rec.scopes.includes(s as Scope))) {
          return refuse({ ok: false, status: 400, error: "invalid_scope", description: "The requested scope is wider than the app's." });
        }
        scopes = SCOPES.filter((s) => asked.includes(s));
      }

      // api-mode.TOKEN.12
      const window = this.liveWindow(await this.storage.get<Window>(`${RATE_PREFIX}t:${rec.clientId}`), MINUTE, now);
      if (window && window.count >= API_LIMITS.tokensPerMinute) {
        const retryAfter = Math.max(1, Math.ceil((window.start + MINUTE - now) / 1000));
        return refuse({ ok: false, status: 429, error: "rate_limited", description: "Too many token requests for this app.", retryAfter });
      }
      await this.storage.put(`${RATE_PREFIX}t:${rec.clientId}`, window ? { count: window.count + 1, start: window.start } : { count: 1, start: now });

      // api-mode.SESSION.1 — the session length, never past the app's own expiry.
      const ttl = Math.min(rec.sessionMs, rec.expiresAt === null ? Infinity : rec.expiresAt - now);
      if (ttl < 1000) return refuse(invalidClient, "invalid_client:not_active");
      // api-mode.TOKEN.9 — opaque; only its SHA-256 is stored, with the app, scopes, cnf.jkt, expiry and address.
      const accessToken = newAccessToken();
      const tokenHash = await sha256Hex(accessToken);
      const tok: TokenRecord = { clientId: rec.clientId, scopes, jkt, exp: now + ttl, ip: input.ip, at: now };
      await this.storage.put(TOKEN_PREFIX + tokenHash, tok);
      await this.audit({ at: now, clientId: rec.clientId, tool: "token", outcome: "ok", ip: input.ip, ms: this.now() - started });
      return { ok: true, accessToken, tokenHash, tokenType: jkt ? "DPoP" : "Bearer", expiresIn: Math.floor(ttl / 1000), scope: scopes.join(" ") };
    });
  }

  /** api-mode.DPOP.3 — a proof's jti once per key within its window; false when already seen. */
  private async takeDpopJti(jkt: string, jti: string, iat: number): Promise<boolean> {
    const key = `${JTI_PREFIX}d:${jkt}:${await sha256Hex(jti)}`;
    const now = this.now();
    if (((await this.storage.get<number>(key)) ?? 0) > now) return false;
    // Kept until the proof could no longer be accepted anyway (iat + window), and at least one window from now.
    await this.storage.put(key, Math.max(now, iat * 1000) + DPOP_WINDOW_S * 1000);
    return true;
  }

  // ─── Tool calls (api-mode.CALL, DPOP) ────────────────────────────

  /**
   * api-mode.CALL.3-4 — token, DPoP proof, account flag, API access switch, address, scope, rate limit, in that order.
   * Refusals of a known app after its token is checked are audited (AUDIT.1).
   */
  authorizeCall(input: CallInput): Promise<CallAnswer> {
    return this.serial(async () => {
      const now = this.now();
      // api-mode.CALL.3 — one answer for a missing, unknown, expired or revoked token.
      const invalidToken: CallAnswer = { ok: false, status: 401, code: "invalid_token", detail: "The access token is missing, invalid or expired. Mint a new one.", dpopError: "invalid_token" };
      const tok = /^[0-9a-f]{64}$/.test(input.tokenHash) ? await this.storage.get<TokenRecord>(TOKEN_PREFIX + input.tokenHash) : undefined;
      if (!tok || tok.exp <= now) return invalidToken;
      const rec = await this.app(tok.clientId);
      // api-mode.REVOKE.2, api-mode.TOKEN.13 — a revoked or expired app's tokens are refused from the next call on.
      if (!rec || !live(rec, now)) return invalidToken;
      const audit = async (answer: CallAnswer & { ok: false }, outcome = answer.code) => {
        await this.audit({ at: now, clientId: rec.clientId, tool: input.tool || "list", outcome, ip: input.ip, ms: 0 });
        return answer;
      };

      if (tok.jkt) {
        // api-mode.DPOP.1-3 — a DPoP-bound token needs the DPoP scheme and a fresh proof by its key.
        if (input.scheme !== "DPoP") return audit(invalidToken, "invalid_token:scheme");
        const badProof: CallAnswer = { ok: false, status: 401, code: "invalid_dpop_proof", detail: "The DPoP proof is missing or invalid.", dpopError: "invalid_dpop_proof" };
        if (!input.dpop) return audit(badProof);
        const proof = await verifyDpopProof(input.dpop, { method: input.method, url: input.url, now: Math.floor(now / 1000), ath: input.ath, nonces: input.nonces });
        if (!proof.ok) return audit({ ...badProof, code: proof.code, dpopError: proof.code }, `${proof.code}:${proof.reason}`);
        // api-mode.DPOP.2 — the proof's key must be the token's (cnf.jkt).
        if (!constantTimeEqual(proof.jkt, tok.jkt)) return audit(invalidToken, "invalid_token:jkt");
        if (!(await this.takeDpopJti(proof.jkt, proof.jti, proof.iat))) return audit(badProof, "invalid_dpop_proof:replayed");
      } else if (input.scheme !== "Bearer") {
        // api-mode.TOKEN.7 — a plain bearer token is used only as one.
        return audit(invalidToken, "invalid_token:scheme");
      }

      if (!input.flagOn) return audit({ ok: false, status: 403, code: "api_mode_off", detail: "API mode is not available for this account." });
      if (!(await this.accessOn())) return audit({ ok: false, status: 403, code: "api_access_off", detail: "API access is turned off for this account." });
      if (!ipAllowed(input.ip, rec.ips)) return audit({ ok: false, status: 403, code: "ip_not_allowed", detail: "This app cannot be used from this address." });

      if (input.tool) {
        // api-mode.SCOPES.3-4 — outside the token's scopes or the app's tools: refused before WhatsApp.
        if (!tok.scopes.includes(input.needs) || (rec.tools.length > 0 && !rec.tools.includes(input.tool))) {
          return audit({ ok: false, status: 403, code: "insufficient_scope", detail: `This app may not call ${input.tool.slice(0, 64)}.` });
        }
        // api-mode.SCOPES.9 — read only for accounts outside API_MODE_WRITE_PHONES, even for an app approved with more.
        if (input.needs !== "read" && input.writeOn === false) {
          return audit({ ok: false, status: 403, code: "scope_not_available", detail: "API apps can only read for now; sending and managing are not available yet." });
        }
        // api-mode.LIMITS.1 — per app, per minute and per hour.
        const minute = this.liveWindow(await this.storage.get<Window>(`${RATE_PREFIX}m:${rec.clientId}`), MINUTE, now);
        const hour = this.liveWindow(await this.storage.get<Window>(`${RATE_PREFIX}h:${rec.clientId}`), HOUR, now);
        const full =
          (minute && minute.count >= API_LIMITS.perMinute && { w: minute, ms: MINUTE }) ||
          (hour && hour.count >= API_LIMITS.perHour && { w: hour, ms: HOUR });
        if (full) {
          const retryAfter = Math.max(1, Math.ceil((full.w.start + full.ms - now) / 1000));
          return audit({ ok: false, status: 429, code: "rate_limited", detail: "Too many calls by this app. Try again later.", retryAfter });
        }
        await this.storage.put(`${RATE_PREFIX}m:${rec.clientId}`, minute ? { count: minute.count + 1, start: minute.start } : { count: 1, start: now });
        await this.storage.put(`${RATE_PREFIX}h:${rec.clientId}`, hour ? { count: hour.count + 1, start: hour.start } : { count: 1, start: now });
        // api-mode.LIST.2
        const month = monthOf(now);
        rec.monthCalls = rec.month === month ? rec.monthCalls + 1 : 1;
        rec.month = month;
        rec.calls += 1;
      }
      rec.lastUsedAt = now;
      rec.lastIp = input.ip;
      await this.storage.put(APP_PREFIX + rec.clientId, rec);
      return { ok: true, clientId: rec.clientId, name: rec.name, scopes: tok.scopes, tools: rec.tools };
    });
  }

  // ─── Audit (api-mode.AUDIT) ──────────────────────────────────────

  /** api-mode.AUDIT.1 — the call's outcome, once it has run. */
  finish(entry: AuditEntry): Promise<void> {
    return this.serial(() => this.audit(entry));
  }

  /** api-mode.AUDIT.3 — the audit log, newest first (optionally one app's). */
  auditLog(clientId?: string, limit = 200): Promise<AuditEntry[]> {
    return this.serial(async () => {
      const all = await this.storage.list<AuditEntry>({ prefix: AUDIT_PREFIX, reverse: true, limit: API_LIMITS.auditMaxEntries });
      return [...all.values()].filter((e) => !clientId || e.clientId === clientId).slice(0, limit);
    });
  }

  // ─── App requests (api-mode.LINK), on the request's own object ───

  /** api-mode.LINK.2-3 — store a new request in its own object. */
  openRequest(rec: RequestRecord): Promise<void> {
    return this.serial(async () => {
      await this.storage.put(REQUEST_KEY, rec);
      await this.storage.setAlarm(rec.createdAt + API_LIMITS.requestKeepMs);
    });
  }

  /** The request with its status now, or null. */
  readRequest(): Promise<{ request: RequestRecord; status: RequestStatus } | null> {
    return this.serial(async () => {
      const rec = await this.storage.get<RequestRecord>(REQUEST_KEY);
      return rec ? { request: rec, status: requestStatus(rec, this.now()) } : null;
    });
  }

  /**
   * api-mode.LINK.3-4 — hold a pending request for one approval by this account. Another account than the one an MCP
   * request is bound to finds nothing (not_found), so a link cannot be approved elsewhere.
   */
  claimRequest(accountRef: string): Promise<{ ok: true; request: RequestRecord } | { ok: false; code: "not_found" | "expired" | "decided" | "busy" }> {
    return this.serial(async () => {
      const now = this.now();
      const rec = await this.storage.get<RequestRecord>(REQUEST_KEY);
      if (!rec || (rec.boundAccount !== null && rec.boundAccount !== accountRef)) return { ok: false, code: "not_found" };
      const status = requestStatus(rec, now);
      if (status === "expired") return { ok: false, code: "expired" };
      if (status !== "pending") return { ok: false, code: "decided" };
      if (rec.claimedUntil !== null && rec.claimedUntil > now) return { ok: false, code: "busy" };
      rec.claimedUntil = now + API_LIMITS.requestClaimMs;
      await this.storage.put(REQUEST_KEY, rec);
      return { ok: true, request: rec };
    });
  }

  /** api-mode.LINK.7 — the request's outcome: approved (with the new app's client id), denied, or released to retry. */
  settleRequest(outcome: { approved: string } | { denied: true } | { release: true }): Promise<void> {
    return this.serial(async () => {
      const rec = await this.storage.get<RequestRecord>(REQUEST_KEY);
      if (!rec || rec.state !== "pending") return;
      if ("approved" in outcome) {
        rec.state = "approved";
        rec.clientId = outcome.approved;
      } else if ("denied" in outcome) {
        rec.state = "denied";
      }
      rec.claimedUntil = null;
      await this.storage.put(REQUEST_KEY, rec);
    });
  }

  // ─── Cleanup (api-mode.AUDIT.2, api-mode.REVOKE.4) ────────────────────────

  /** Drops old audit entries, spent jti and token records, long-dead apps, and a request past its keep time. */
  expire(): Promise<void> {
    return this.serial(async () => {
      const now = this.now();
      const request = await this.storage.get<RequestRecord>(REQUEST_KEY);
      if (request) {
        if (now >= request.createdAt + API_LIMITS.requestKeepMs) await this.storage.deleteAll();
        else await this.storage.setAlarm(request.createdAt + API_LIMITS.requestKeepMs);
        return;
      }
      // api-mode.AUDIT.2 — older than the retention, or past the newest auditMaxEntries: deleted.
      const audits = [...(await this.storage.list<AuditEntry>({ prefix: AUDIT_PREFIX, reverse: true })).entries()];
      let kept = 0;
      for (const [key, entry] of audits) {
        if (kept < API_LIMITS.auditMaxEntries && now - entry.at < API_LIMITS.auditRetentionMs) kept++;
        else await this.storage.delete(key);
      }
      for (const [key, until] of await this.storage.list<number>({ prefix: JTI_PREFIX })) {
        if (until <= now) await this.storage.delete(key);
      }
      for (const [key, tok] of await this.storage.list<TokenRecord>({ prefix: TOKEN_PREFIX })) {
        if (tok.exp <= now) await this.storage.delete(key);
      }
      const keep: string[] = [];
      for (const id of await this.ids()) {
        const rec = await this.app(id);
        if (!rec) continue;
        const deadSince = rec.revokedAt ?? (rec.expiresAt !== null && rec.expiresAt <= now ? rec.expiresAt : null);
        if (deadSince !== null && now - deadSince >= API_LIMITS.tombstoneMs) {
          await this.storage.delete(APP_PREFIX + id);
          for (const w of ["t", "m", "h"]) await this.storage.delete(`${RATE_PREFIX}${w}:${id}`);
        } else {
          keep.push(id);
        }
      }
      await this.storage.put("ids", keep);
      await this.scheduleCleanup(now);
    });
  }

  private liveWindow(w: Window | undefined, windowMs: number, now: number): Window | undefined {
    return w && now - w.start >= 0 && now - w.start < windowMs ? w : undefined;
  }

  private async audit(entry: AuditEntry): Promise<void> {
    await this.storage.put(auditKey(entry.at), entry);
    await this.scheduleCleanup(entry.at);
  }

  /** A cleanup within the hour; an alarm already set is kept, so steady traffic never postpones it. */
  private async scheduleCleanup(now: number): Promise<void> {
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(now + HOUR);
  }
}
