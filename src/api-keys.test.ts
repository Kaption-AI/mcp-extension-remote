/**
 * api-mode (Kaption-AI monorepo features/mcp/api-mode.feature.yaml) — the keys of one account: creation rules, expiry,
 * scopes, IP binding, revocation, rate limits and the audit log.
 */
import { describe, expect, it } from "vitest";
import {
  API_KEY_LIMITS,
  ApiKeysCore,
  DEFAULT_EXPIRY,
  hashSecret,
  ipAllowed,
  normalizeCidr,
  parseToken,
  scopeFor,
} from "./api-keys";
import { MemoryKeyStorage } from "./test-support/fake-api-keys";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const tools = (name: string) => ["get_analytics", "list_communities"].includes(name);

function setup(start = Date.UTC(2026, 11, 2, 12)) {
  let now = start;
  const storage = new MemoryKeyStorage();
  const core = new ApiKeysCore(storage, () => now);
  return { core, storage, advance: (ms: number) => (now += ms), now: () => now };
}

async function created(core: ApiKeysCore, input: Record<string, unknown> = {}) {
  const answer = await core.create({ name: "My server", ...input }, tools);
  if (!answer.ok) throw new Error(`create failed: ${answer.code}`);
  const parsed = parseToken(answer.secret)!;
  return { key: answer.key, token: answer.secret, id: parsed.id, raw: parsed.secret };
}

describe("api-mode keys", () => {
  it("api-mode.KEYS.2 — a key reads kak_<16-char id>_<43-char secret> and parses back", async () => {
    const { core } = setup();
    const key = await created(core);
    expect(key.token).toMatch(/^kak_[A-Za-z0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(key.id).toBe(key.key.id);
    expect(parseToken("kak_short_x")).toBeNull();
  });

  it("api-mode.KEYS.3 — only the SHA-256 of the secret is stored, never the secret or the token", async () => {
    const { core, storage } = setup();
    const key = await created(core);
    const stored = JSON.stringify([...storage.data.values()]);
    expect(stored).not.toContain(key.token);
    expect(stored).not.toContain(key.raw);
    expect(stored).toContain(await hashSecret(key.raw));
  });

  it("api-mode.LIST.1 — lists show the key's settings and status, never its secret or hash", async () => {
    const { core } = setup();
    const key = await created(core, { ips: ["203.0.113.7"] });
    const [listed] = await core.list();
    expect(listed).toMatchObject({ id: key.id, name: "My server", scopes: ["read"], ips: ["203.0.113.7/32"], status: "active", permanent: false });
    expect(JSON.stringify(listed)).not.toContain("hash");
    expect(JSON.stringify(listed)).not.toContain(key.raw);
  });

  it("api-mode.KEYS.7 — a key needs a name of 1-60 characters", async () => {
    const { core } = setup();
    expect(await core.create({ name: "" }, tools)).toMatchObject({ ok: false, code: "invalid_name" });
    expect(await core.create({ name: "x".repeat(61) }, tools)).toMatchObject({ ok: false, code: "invalid_name" });
  });

  it("api-mode.KEYS.6 — at most 10 active keys per account; a revoked one frees a place", async () => {
    const { core } = setup();
    const keys = [];
    for (let i = 0; i < API_KEY_LIMITS.activeKeysPerAccount; i++) keys.push(await created(core));
    expect(await core.create({ name: "one more" }, tools)).toMatchObject({ ok: false, code: "too_many_keys", status: 409 });
    await core.revoke(keys[0].id);
    expect((await core.create({ name: "one more" }, tools)).ok).toBe(true);
  });
});

describe("api-mode expiry", () => {
  it("api-mode.EXPIRY.2 — no lifetime named: the 7-day default, never permanent", async () => {
    const { core, now } = setup();
    const key = await created(core);
    expect(DEFAULT_EXPIRY).toBe("7d");
    expect(key.key.expiresAt).toBe(now() + 7 * DAY);
    expect(key.key.permanent).toBe(false);
  });

  it("api-mode.EXPIRY.1 — 1h, 24h, 7d, 30d and 90d are accepted; anything else is refused", async () => {
    const { core, now } = setup();
    for (const [choice, ms] of [["1h", HOUR], ["24h", DAY], ["30d", 30 * DAY], ["90d", 90 * DAY]] as const) {
      expect((await created(core, { expires: choice })).key.expiresAt).toBe(now() + ms);
    }
    expect(await core.create({ name: "k", expires: "1y" }, tools)).toMatchObject({ ok: false, code: "invalid_expiry" });
    expect(await core.create({ name: "k", expires: 3600 }, tools)).toMatchObject({ ok: false, code: "invalid_expiry" });
  });

  it("api-mode.EXPIRY.3 — a permanent key needs expires=never and confirm_permanent=true", async () => {
    const { core } = setup();
    expect(await core.create({ name: "k", expires: "never", ips: ["198.51.100.0/24"] }, tools)).toMatchObject({ ok: false, code: "permanent_not_confirmed" });
    const key = await created(core, { expires: "never", confirm_permanent: true, ips: ["198.51.100.0/24"] });
    expect(key.key).toMatchObject({ expiresAt: null, permanent: true });
  });

  it("api-mode.EXPIRY.4 — a permanent key must be bound to at least one address", async () => {
    const { core } = setup();
    expect(await core.create({ name: "k", expires: "never", confirm_permanent: true }, tools)).toMatchObject({ ok: false, code: "permanent_needs_ips" });
  });

  it("api-mode.EXPIRY.5 — an expired key is refused like an unknown one, and listed as expired", async () => {
    const { core, advance } = setup();
    const key = await created(core, { expires: "1h" });
    advance(HOUR);
    expect(await core.authorize({ keyId: key.id, secret: key.raw, ip: "203.0.113.7", tool: "get_analytics", needs: "read" })).toMatchObject({ ok: false, status: 401, code: "invalid_key" });
    expect((await core.list())[0].status).toBe("expired");
  });
});

describe("api-mode scopes", () => {
  it("api-mode.SCOPES.1, api-mode.SCOPES.5 — read by default; send and manage cannot be created yet", async () => {
    const { core } = setup();
    expect((await created(core)).key.scopes).toEqual(["read"]);
    expect(await core.create({ name: "k", scopes: ["send"] }, tools)).toMatchObject({ ok: false, code: "scope_unavailable" });
    expect(await core.create({ name: "k", scopes: ["admin"] }, tools)).toMatchObject({ ok: false, code: "invalid_scopes" });
  });

  it("api-mode.SCOPES.2 — a tool needs read when read-only, send for sends, manage for other writes", () => {
    const readOnly = (t: string) => t === "get_analytics";
    expect(scopeFor("get_analytics", readOnly)).toBe("read");
    expect(scopeFor("send_message", readOnly)).toBe("send");
    expect(scopeFor("manage_labels", readOnly)).toBe("manage");
  });

  it("api-mode.SCOPES.3 — a key limited to some tools refuses the others (403 scope_denied, audited)", async () => {
    const { core } = setup();
    expect(await core.create({ name: "k", tools: ["send_message"] }, tools)).toMatchObject({ ok: false, code: "invalid_tools" });
    const key = await created(core, { tools: ["list_communities"] });
    const secret = key.raw;
    expect((await core.authorize({ keyId: key.id, secret, ip: "1.2.3.4", tool: "list_communities", needs: "read" })).ok).toBe(true);
    expect(await core.authorize({ keyId: key.id, secret, ip: "1.2.3.4", tool: "get_analytics", needs: "read" })).toMatchObject({ ok: false, status: 403, code: "scope_denied" });
    expect((await core.auditLog())[0]).toMatchObject({ keyId: key.id, tool: "get_analytics", outcome: "scope_denied" });
  });

  it("api-mode.SCOPES.4 — a read key cannot call a tool that needs send or manage", async () => {
    const { core } = setup();
    const key = await created(core);
    expect(await core.authorize({ keyId: key.id, secret: key.raw, ip: "1.2.3.4", tool: "send_message", needs: "send" })).toMatchObject({ ok: false, code: "scope_denied" });
  });
});

describe("api-mode IP binding", () => {
  it("api-mode.IP.1 — IPv4/IPv6 addresses and CIDR ranges are normalized; junk and /0 are refused", () => {
    expect(normalizeCidr("203.0.113.7")).toBe("203.0.113.7/32");
    expect(normalizeCidr("198.51.100.77/24")).toBe("198.51.100.0/24");
    expect(normalizeCidr("2001:db8::1")).toBe("2001:db8:0:0:0:0:0:1/128");
    expect(normalizeCidr("2001:db8::/32")).toBe("2001:db8:0:0:0:0:0:0/32");
    for (const bad of ["300.1.1.1", "1.2.3", "1.2.3.4/33", "0.0.0.0/0", "::/0", "example.com", "1.2.3.4/24/1", 7]) {
      expect(normalizeCidr(bad)).toBeNull();
    }
  });

  it("api-mode.IP.2 — an address inside an entry passes; others fail; an empty list allows any", () => {
    expect(ipAllowed("198.51.100.200", ["198.51.100.0/24"])).toBe(true);
    expect(ipAllowed("198.51.101.1", ["198.51.100.0/24"])).toBe(false);
    expect(ipAllowed("2001:db8::abcd", ["2001:db8:0:0:0:0:0:0/32"])).toBe(true);
    expect(ipAllowed("::ffff:198.51.100.9", ["198.51.100.0/24"])).toBe(true);
    expect(ipAllowed("198.51.100.9", ["2001:db8:0:0:0:0:0:0/32"])).toBe(false);
    expect(ipAllowed("", ["198.51.100.0/24"])).toBe(false);
    expect(ipAllowed("9.9.9.9", [])).toBe(true);
  });

  it("api-mode.IP.3 — a call from outside the key's addresses is refused (403 ip_not_allowed) and audited", async () => {
    const { core } = setup();
    const key = await created(core, { ips: ["203.0.113.7"] });
    const secret = key.raw;
    expect(await core.authorize({ keyId: key.id, secret, ip: "203.0.113.8", tool: "get_analytics", needs: "read" })).toMatchObject({ ok: false, status: 403, code: "ip_not_allowed" });
    expect((await core.authorize({ keyId: key.id, secret, ip: "203.0.113.7", tool: "get_analytics", needs: "read" })).ok).toBe(true);
    expect((await core.auditLog(key.id)).map((e) => e.outcome)).toEqual(["ip_not_allowed"]);
  });

  it("api-mode.IP.1 — more than 10 entries or an invalid entry refuses the key", async () => {
    const { core } = setup();
    const many = Array.from({ length: 11 }, (_, i) => `10.0.0.${i}`);
    expect(await core.create({ name: "k", ips: many }, tools)).toMatchObject({ ok: false, code: "invalid_ips" });
    expect(await core.create({ name: "k", ips: ["nope"] }, tools)).toMatchObject({ ok: false, code: "invalid_ips" });
  });
});

describe("api-mode calls and revocation", () => {
  it("api-mode.CALL.3 — a wrong secret answers the same 401 as an unknown key, and is not audited", async () => {
    const { core } = setup();
    const key = await created(core);
    const wrong = "A".repeat(43);
    expect(await core.authorize({ keyId: key.id, secret: wrong, ip: "1.2.3.4", tool: "get_analytics", needs: "read" })).toMatchObject({ ok: false, status: 401, code: "invalid_key" });
    expect(await core.authorize({ keyId: "Z".repeat(16), secret: wrong, ip: "1.2.3.4", tool: "get_analytics", needs: "read" })).toMatchObject({ ok: false, status: 401, code: "invalid_key" });
    expect(await core.auditLog()).toEqual([]);
  });

  it("api-mode.REVOKE.2, api-mode.REVOKE.3 — a revoked key is refused at once and listed as revoked", async () => {
    const { core } = setup();
    const key = await created(core);
    const secret = key.raw;
    expect((await core.authorize({ keyId: key.id, secret, ip: "1.2.3.4", tool: "get_analytics", needs: "read" })).ok).toBe(true);
    expect(await core.revoke(key.id)).toBe(true);
    expect(await core.authorize({ keyId: key.id, secret, ip: "1.2.3.4", tool: "get_analytics", needs: "read" })).toMatchObject({ ok: false, code: "invalid_key" });
    expect((await core.list())[0].status).toBe("revoked");
    expect(await core.revoke(key.id)).toBe(true);
    expect(await core.revoke("nope")).toBe(false);
  });

  it("api-mode.LIST.2 — last use, last address and call count are kept per key", async () => {
    const { core, now } = setup();
    const key = await created(core);
    await core.authorize({ keyId: key.id, secret: key.raw, ip: "203.0.113.9", tool: "get_analytics", needs: "read" });
    expect((await core.list())[0]).toMatchObject({ lastUsedAt: now(), lastIp: "203.0.113.9", calls: 1 });
  });

  it("api-mode.LIMITS.1 — 60 calls a minute per key, then 429 with Retry-After; the next minute works again", async () => {
    const { core, advance } = setup();
    const key = await created(core);
    const call = () => core.authorize({ keyId: key.id, secret: key.raw, ip: "1.2.3.4", tool: "get_analytics", needs: "read" });
    for (let i = 0; i < API_KEY_LIMITS.perMinute; i++) expect((await call()).ok).toBe(true);
    const refused = await call();
    expect(refused).toMatchObject({ ok: false, status: 429, code: "rate_limited" });
    expect((refused as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
    advance(60_000);
    expect((await call()).ok).toBe(true);
  });

  it("api-mode.LIMITS.1 — 1000 calls an hour per key", async () => {
    const { core, advance } = setup();
    const key = await created(core);
    const call = () => core.authorize({ keyId: key.id, secret: key.raw, ip: "1.2.3.4", tool: "get_analytics", needs: "read" });
    for (let i = 0; i < API_KEY_LIMITS.perHour; i++) {
      if (i > 0 && i % API_KEY_LIMITS.perMinute === 0) advance(60_000);
      expect((await call()).ok).toBe(true);
    }
    advance(60_000);
    expect(await call()).toMatchObject({ ok: false, code: "rate_limited" });
  });

  it("api-mode.STORE.3 — parallel calls are each counted", async () => {
    const { core } = setup();
    const key = await created(core);
    const secret = key.raw;
    await Promise.all(Array.from({ length: 70 }, () => core.authorize({ keyId: key.id, secret, ip: "1.2.3.4", tool: "get_analytics", needs: "read" })));
    expect((await core.list())[0].calls).toBe(API_KEY_LIMITS.perMinute);
  });

  it("api-mode.AUDIT.1-3 — finished calls are logged (no arguments), newest first, filterable by key", async () => {
    const { core, advance } = setup();
    const a = await created(core);
    const b = await created(core);
    await core.finish({ at: 1, keyId: a.id, tool: "get_analytics", outcome: "ok", ip: "1.2.3.4", ms: 120 });
    advance(1);
    await core.finish({ at: 2, keyId: b.id, tool: "list_communities", outcome: "offline", ip: "1.2.3.4", ms: 5 });
    expect((await core.auditLog()).map((e) => e.keyId)).toEqual([b.id, a.id]);
    expect(await core.auditLog(a.id)).toEqual([{ at: 1, keyId: a.id, tool: "get_analytics", outcome: "ok", ip: "1.2.3.4", ms: 120 }]);
  });

  it("api-mode.AUDIT.2, REVOKE.4 — old audit entries and keys dead for 30 days are deleted", async () => {
    const { core, advance, storage } = setup();
    const key = await created(core, { expires: "1h" });
    await core.finish({ at: Date.UTC(2026, 11, 2, 12), keyId: key.id, tool: "get_analytics", outcome: "ok", ip: "1.2.3.4", ms: 1 });
    advance(HOUR + 30 * DAY);
    await core.expire();
    expect(await core.list()).toEqual([]);
    expect(await core.auditLog()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });
});
