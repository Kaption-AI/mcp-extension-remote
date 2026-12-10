/**
 * mcp.CLOUD_RELAY.13 — after hibernation the relay room can still hold the extension's older sockets. The socket that
 * speaks is the one answered (with its own auth state), and once it authenticates the older ones are closed. Before,
 * auth_ok went to an old socket and the extension retried for ever ("Cloud relay unreachable after 5 attempts").
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("./otp", () => ({
  validateJwt: vi.fn(async () => "15555550123"),
  deriveAccountRef: vi.fn(async () => "acct_test"),
  validateExtensionSession: vi.fn(async () => null),
  sanitizeAccountRefForLog: (ref: string) => ref,
  sealState: vi.fn(async (data: unknown) => `sealed:${JSON.stringify(data)}`),
  openState: vi.fn(async (token: string) => (token.startsWith("sealed:") ? JSON.parse(token.slice(7)) : null)),
}));

vi.mock("./phone-alias", () => ({ rememberPhoneAlias: vi.fn(async () => undefined) }));

import { RelayRoom } from "./relay-room";
import { rememberPhoneAlias } from "./phone-alias";

function socket(attachment: unknown = null) {
  const s = {
    sent: [] as string[],
    closed: null as null | { code: number; reason: string },
    attachment,
    send(data: string) { this.sent.push(data); },
    close(code: number, reason: string) { this.closed = { code, reason }; },
    serializeAttachment(value: unknown) { this.attachment = value; },
    deserializeAttachment() { return this.attachment; },
  };
  return s;
}

function room(sockets: ReturnType<typeof socket>[]) {
  const ctx = { getWebSockets: () => sockets, acceptWebSocket: () => undefined };
  return new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y" } as any);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("mcp.CLOUD_RELAY.13 the socket that speaks is the one answered", () => {
  it("auth_ok reaches the new socket, not an old authenticated one; leftover unauthenticated sockets are closed (CLOUD_RELAY.15 keeps other clients)", async () => {
    const stale = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test" });
    const unauthOld = socket({ authenticated: false, accountRef: null, room: "acct_test" });
    const fresh = socket({ authenticated: false, accountRef: null, room: "acct_test" });
    const r = room([stale, unauthOld, fresh]);
    await r.webSocketMessage(fresh as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(fresh.sent.map((m) => JSON.parse(m))).toEqual([{ type: "auth_ok", phone: "15555550123" }]);
    expect(stale.sent).toEqual([]);
    expect(stale.closed).toBeNull();
    expect(unauthOld.closed?.code).toBe(4000);
    expect(fresh.closed).toBeNull();
    expect(fresh.attachment).toEqual({ authenticated: true, accountRef: "acct_test", aliasChecked: true, room: "acct_test", authAt: expect.any(Number) });
  });

  it("a message from a socket that never authenticated is refused on that socket, whatever else is in the room", async () => {
    const stale = socket({ authenticated: true, accountRef: "acct_test" });
    const fresh = socket(null);
    const r = room([stale, fresh]);
    await r.webSocketMessage(fresh as any, JSON.stringify({ type: "ping" }));
    await r.webSocketMessage(fresh as any, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
    expect(stale.sent).toEqual([]);
    expect(fresh.sent.map((m) => JSON.parse(m))).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ message: "Not authenticated. Send auth message first." }) }),
      expect.objectContaining({ error: expect.objectContaining({ message: "Not authenticated. Send auth message first." }) }),
    ]);
  });
});

describe("mcp.CLOUD_RELAY.14 a room only authenticates its own account", () => {
  it("a valid session for another account is refused in this room, and the socket closed", async () => {
    const fresh = socket({ authenticated: false, accountRef: null, room: "acct_victim" });
    const r = room([fresh]);
    await r.webSocketMessage(fresh as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(fresh.sent.map((m) => JSON.parse(m))).toEqual([{ type: "auth_error", error: "Invalid or expired JWT" }]);
    expect(fresh.closed?.code).toBe(4001);
    expect(fresh.attachment).toMatchObject({ authenticated: false });
  });

  it("a room that doesn't know whose it is authenticates nobody", async () => {
    const fresh = socket({ authenticated: false, accountRef: null });
    const r = room([fresh]);
    await r.webSocketMessage(fresh as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(fresh.closed?.code).toBe(4001);
  });
});

describe("mcp.CLOUD_RELAY.15 several clients of one account stay connected", () => {
  it("two clients authenticating in turn never close each other; requests go to the newest", async () => {
    const app = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const browser = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const r = room([app, browser]);
    await r.webSocketMessage(app as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await r.webSocketMessage(browser as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    // A later millisecond than the browser's handshake: in the same one the two tie (flaky under a loaded run).
    await new Promise((resolve) => setTimeout(resolve, 5));
    await r.webSocketMessage(app as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(app.closed).toBeNull();
    expect(browser.closed).toBeNull();
    expect(r.isExtensionConnected()).toBe(true);
    const call = r.handleMcpRequest("tools/call", { name: "query" });
    const sentTo = [app, browser].filter((s) => s.sent.some((m) => JSON.parse(m).method === "tools/call"));
    expect(sentTo).toEqual([app]);
    const id = JSON.parse(app.sent.find((m) => JSON.parse(m).method === "tools/call")!).id;
    await r.webSocketMessage(app as any, JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }));
    await expect(call).resolves.toEqual({ ok: true });
  });

  it("an attempt left unauthenticated past 30 s is closed; a fresh one is not", async () => {
    const abandoned = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() - 60_000 });
    const handshaking = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const fresh = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const r = room([abandoned, handshaking, fresh]);
    await r.webSocketMessage(fresh as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(abandoned.closed?.code).toBe(4000);
    expect(handshaking.closed).toBeNull();
  });

  it("when the serving client leaves, the other one serves; only the closed socket's requests fail", async () => {
    const app = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const browser = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 2 });
    const r = room([app, browser]);
    const first = r.handleMcpRequest("tools/call", { name: "query" });
    expect(browser.sent.length).toBe(1);
    await r.webSocketClose(browser as any);
    await expect(first).rejects.toThrow("Extension disconnected");
    (r as any).ctx.getWebSockets = () => [app];
    const second = r.handleMcpRequest("tools/call", { name: "query" });
    expect(app.sent.length).toBe(1);
    const id = JSON.parse(app.sent[0]).id;
    await r.webSocketMessage(app as any, JSON.stringify({ jsonrpc: "2.0", id, result: 1 }));
    await expect(second).resolves.toBe(1);
  });
});

describe("mcp.CLOUD_RELAY.17 the extension's sign-in records its phone's other Brazilian form", () => {
  it("after a JWT handshake the room asks for the alias with the proven phone and its own account", async () => {
    const fresh = socket({ authenticated: false, accountRef: null, room: "acct_test" });
    const r = room([fresh]);
    await r.webSocketMessage(fresh as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(rememberPhoneAlias).toHaveBeenCalledWith(undefined, "15555550123", "acct_test", "y");
  });
});

describe("phone-alias.AR.5 a socket that survived the deploy records the alias at its next message", () => {
  it("phone-alias.AR.5 — opens its sealed phone once and asks for the alias; later messages and sign-ins don't repeat it", async () => {
    vi.mocked(rememberPhoneAlias).mockClear();
    const ws = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1, gateSeal: `sealed:${JSON.stringify({ phone: "5492975486455" })}` });
    const ctx = { getWebSockets: () => [ws], acceptWebSocket: () => undefined };
    const r = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "z" } as any);
    await r.webSocketMessage(ws as any, JSON.stringify({ type: "ping" }));
    await flush();
    expect(rememberPhoneAlias).toHaveBeenCalledWith(undefined, "5492975486455", "acct_test", "y");
    expect((ws.attachment as any).aliasChecked).toBe(true);
    await r.webSocketMessage(ws as any, JSON.stringify({ type: "ping" }));
    await flush();
    expect(rememberPhoneAlias).toHaveBeenCalledTimes(1);
  });

  it("phone-alias.AR.5 — a socket with no sealed phone is marked and asks nothing", async () => {
    vi.mocked(rememberPhoneAlias).mockClear();
    const ws = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const r = room([ws]);
    await r.webSocketMessage(ws as any, JSON.stringify({ type: "ping" }));
    await flush();
    expect(rememberPhoneAlias).not.toHaveBeenCalled();
    expect((ws.attachment as any).aliasChecked).toBe(true);
  });
});

describe("business-plans.MCP_LEDGER.9, MCP_LEDGER.16 the metered marker and the phone the ledger asks with", () => {
  const meteredRoom = (sockets: ReturnType<typeof socket>[], on: boolean) => {
    const ctx = { getWebSockets: () => sockets, acceptWebSocket: () => undefined };
    return new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "z", ...(on ? { MCP_OVERAGE_LEDGER: "on" } : {}) } as any);
  };

  it("business-plans.MCP_LEDGER.9 — a metered call carries kaption.metered beside its params; others carry nothing new", async () => {
    const ext = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const r = meteredRoom([ext], true);
    void r.handleMcpRequest("query", { entity: "messages" }, { metered: true });
    void r.handleMcpRequest("query", { entity: "messages" });
    const sent = ext.sent.map((m) => JSON.parse(m));
    expect(sent[0]).toMatchObject({ method: "query", params: { entity: "messages" }, kaption: { metered: true } });
    expect(sent[1]).not.toHaveProperty("kaption");
  });

  it("business-plans.MCP_LEDGER.16 — the signed-in phone is sealed into the socket only with the switch on", async () => {
    const on = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const r = meteredRoom([on], true);
    await r.webSocketMessage(on as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect((on.attachment as any).phoneSeal).toMatch(/^sealed:/);
    expect(await r.meteringPhone()).toBe("15555550123");

    const off = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const r2 = meteredRoom([off], false);
    await r2.webSocketMessage(off as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect((off.attachment as any).phoneSeal).toBeUndefined();
    expect(await r2.meteringPhone()).toBeNull();
  });
});

describe("mcp-usage-ledger.NO_ACCESS.1 the disabled-account check has the phone even with metering off", () => {
  it("mcp-usage-ledger.NO_ACCESS.1 — with DISABLED_FULL_GATING_PHONES set and metering off, the gate phone is sealed and the metering phone is not", async () => {
    const ws = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const ctx = { getWebSockets: () => [ws], acceptWebSocket: () => undefined };
    const r = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "z", DISABLED_FULL_GATING_PHONES: "*" } as any);
    await r.webSocketMessage(ws as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect((ws.attachment as any).gateSeal).toMatch(/^sealed:/);
    expect((ws.attachment as any).phoneSeal).toBeUndefined();
    expect(await r.gatePhone()).toBe("15555550123");
    expect(await r.meteringPhone()).toBeNull();
  });

  it("mcp-usage-ledger.NO_ACCESS.1 — a socket signed in before the seal existed is closed with 1012 so it signs in again", async () => {
    const ws = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: Date.now() - 3_600_000 });
    const closed: unknown[] = [];
    (ws as any).close = (code: number, reason: string) => closed.push([code, reason]);
    const store = new Map<string, unknown>();
    const storage = { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); } };
    const ctx = { getWebSockets: () => [ws], acceptWebSocket: () => undefined, storage };
    const r = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "z", DISABLED_FULL_GATING_PHONES: "*" } as any);
    expect(await r.gatePhone()).toBeNull();
    expect(closed).toEqual([[1012, "Please sign in again"]]);
    // Asked once: a second call within 6 hours closes nothing.
    expect(await r.gatePhone()).toBeNull();
    expect(closed.length).toBe(1);
    // Without a gating list nothing is closed.
    const ws2 = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const closed2: unknown[] = [];
    (ws2 as any).close = (code: number) => closed2.push(code);
    const r2 = new RelayRoom({ getWebSockets: () => [ws2], acceptWebSocket: () => undefined } as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "z" } as any);
    expect(await r2.gatePhone()).toBeNull();
    expect(closed2).toEqual([]);
  });

  it("mcp-usage-ledger.NO_ACCESS.1 — with no gating list and metering off nothing is sealed", async () => {
    const ws = socket({ authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() });
    const ctx = { getWebSockets: () => [ws], acceptWebSocket: () => undefined };
    const r = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "z" } as any);
    await r.webSocketMessage(ws as any, JSON.stringify({ type: "auth", jwt: "a.b.c" }));
    await flush();
    expect(await r.gatePhone()).toBeNull();
  });
});

describe("mcp-local-hub-growth.CLIENT.3 the calling AI app travels beside the call", () => {
  it("mcp-local-hub-growth.CLIENT.3 — a call with a client carries client {name, version} at the top level beside kaption, outside params", async () => {
    const ext = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const r = room([ext]);
    void r.handleMcpRequest("query", { entity: "messages" }, { metered: true, client: { name: "claude-ai", version: "0.1.0" } });
    void r.handleMcpRequest("query", { entity: "messages" });
    const sent = ext.sent.map((m) => JSON.parse(m));
    expect(sent[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      params: { entity: "messages" },
      kaption: { metered: true },
      client: { name: "claude-ai", version: "0.1.0" },
    });
    expect(sent[1]).not.toHaveProperty("client");
  });
});

describe("mcp.RELAY_FILES.1, 10 download links on download_media and the calls they keep open", () => {
  const filesRoom = (sockets: ReturnType<typeof socket>[], env: Record<string, unknown> = {}) => {
    const ctx = { getWebSockets: () => sockets, acceptWebSocket: () => undefined };
    return new RelayRoom(ctx as any, {
      JWT_SECRET: "x", PHONE_REF_SECRET: "y", EPHEMERAL_STATE_SECRET: "files-secret", FILES: {}, MEDIA_FILES: {}, MEDIA_LINKS: "on", ...env,
    } as any);
  };

  it("mcp.RELAY_FILES.1 a download_media call carries media_links with a ticket for this room's account; other tools never", async () => {
    const { verifyTicket } = await import("./media-links");
    const app = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const r = filesRoom([app]);
    (r as any).accountRef = "acct_test";
    void r.handleMcpRequest("download_media", { message_id: "m", conversation_id: "c" }).catch(() => undefined);
    void r.handleMcpRequest("query", { entity: "messages" }).catch(() => undefined);
    // The ticket is signed (WebCrypto) before the call goes out.
    for (let i = 0; i < 100 && app.sent.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    const sent = app.sent.map((m) => JSON.parse(m));
    const media = sent.find((m) => m.method === "download_media");
    const query = sent.find((m) => m.method === "query");
    const offer = media.kaption.media_links;
    expect(offer).toMatchObject({ v: 1, upload_url: "https://mcp-ext.kaptionai.com/files/uploads", part_bytes: 8 * 1024 * 1024, max_bytes: 2 * 1024 ** 3, expires_in: 3600 });
    expect(await verifyTicket("files-secret", offer.ticket)).toBe("acct_test");
    expect(query.kaption).toBeUndefined();
  });

  it("MEDIA_LINKS off: no offer", async () => {
    const app = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
    const r = filesRoom([app], { MEDIA_LINKS: "off" });
    (r as any).accountRef = "acct_test";
    void r.handleMcpRequest("download_media", {}).catch(() => undefined);
    for (let i = 0; i < 100 && app.sent.length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(JSON.parse(app.sent[0]).kaption).toBeUndefined();
  });

  it("mcp.RELAY_FILES.10 call_progress restarts the 2-minute timeout, never past 15 minutes", async () => {
    vi.useFakeTimers();
    try {
      const app = socket({ authenticated: true, accountRef: "acct_test", room: "acct_test", authAt: 1 });
      const r = filesRoom([app], { FILES: undefined });
      const outcome = r.handleMcpRequest("download_media", {}).then(() => "ok", (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(0);
      const id = JSON.parse(app.sent[0]).id;
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(110_000);
        await r.webSocketMessage(app as any, JSON.stringify({ type: "call_progress", id }));
      }
      // 11 minutes in: still open; answered normally.
      await r.webSocketMessage(app as any, JSON.stringify({ jsonrpc: "2.0", id, result: { download_url: "https://mcp.kaptionai.com/files/x" } }));
      expect(await outcome).toBe("ok");

      const late = r.handleMcpRequest("download_media", {}).then(() => "ok", (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(0);
      const id2 = JSON.parse(app.sent[1]).id;
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(100_000);
        await r.webSocketMessage(app as any, JSON.stringify({ type: "call_progress", id: id2 }));
      }
      await vi.advanceTimersByTimeAsync(200_000);
      expect(await late).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });
});
