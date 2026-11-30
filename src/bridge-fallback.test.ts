/**
 * mcp-bridge-resume.RELAY_FALLBACK (Kaption-AI monorepo features/mcp/mcp-bridge-resume.feature.yaml) — with several
 * bridges of one account signed in (Kaption.app and a browser), a silent one is passed over and a call stuck on it
 * moves to a live one; MCP_BRIDGE_FALLBACK unset, the newest signed-in bridge serves as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./otp", () => ({
  validateJwt: vi.fn(async () => "15555550123"),
  deriveAccountRef: vi.fn(async () => "acct_test"),
  validateExtensionSession: vi.fn(async () => null),
  sanitizeAccountRefForLog: (ref: string) => ref,
  sealState: vi.fn(async (data: unknown) => `sealed:${JSON.stringify(data)}`),
  openState: vi.fn(async () => null),
}));
vi.mock("./phone-alias", () => ({ rememberPhoneAlias: vi.fn(async () => undefined) }));

import { bridgeFallbackOn, RelayRoom, SILENT_BRIDGE_MS } from "./relay-room";

type FakeSocket = ReturnType<typeof socket>;
function socket() {
  return {
    sent: [] as string[],
    closed: null as null | { code: number; reason: string },
    attachment: { authenticated: false, accountRef: null, room: "acct_test", openedAt: Date.now() } as any,
    send(data: string) { this.sent.push(data); },
    close(code: number, reason: string) { this.closed = { code, reason }; },
    serializeAttachment(value: unknown) { this.attachment = value; },
    deserializeAttachment() { return this.attachment; },
    calls() { return this.sent.map((m) => JSON.parse(m)).filter((m) => m.method); },
  };
}

function harness(env: Record<string, unknown> = { MCP_BRIDGE_FALLBACK: "on" }) {
  const sockets: FakeSocket[] = [];
  const data = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => { data.set(key, value); },
    setAlarm: async () => undefined,
  };
  const ctx = { getWebSockets: () => sockets, acceptWebSocket: () => undefined, storage, waitUntil: () => undefined };
  const room = new RelayRoom(ctx as any, { JWT_SECRET: "x", PHONE_REF_SECRET: "y", ...env } as any);
  const connect = async () => {
    const s = socket();
    sockets.push(s);
    await room.webSocketMessage(s as any, JSON.stringify({ type: "auth", jwt: "a.b.c", features: {} }));
    await flush();
    return s;
  };
  const ping = (s: FakeSocket) => room.webSocketMessage(s as any, JSON.stringify({ type: "ping" }));
  const answer = (s: FakeSocket, id: number, result: unknown = { ok: true }) =>
    room.webSocketMessage(s as any, JSON.stringify({ jsonrpc: "2.0", id, result }));
  /** Advance `ms`, `alive` pinging every 30 s as a real bridge does. */
  const pass = async (ms: number, alive: FakeSocket[]) => {
    for (let left = ms; left > 0; left -= 30_000) {
      await vi.advanceTimersByTimeAsync(Math.min(30_000, left));
      for (const s of alive) await ping(s);
    }
  };
  return { room, sockets, connect, ping, answer, pass };
}

const flush = () => vi.advanceTimersByTimeAsync(1);
function settled<T>(p: Promise<T>) {
  const out: { state: "pending" | "resolved" | "rejected"; value?: unknown } = { state: "pending" };
  p.then((value) => Object.assign(out, { state: "resolved", value }), (value) => Object.assign(out, { state: "rejected", value }));
  return out;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const READ = { resume: { retry: true } };

describe("mcp-bridge-resume.RELAY_FALLBACK", () => {
  it("mcp-bridge-resume.RELAY_FALLBACK.3 — only \"on\" turns it on", () => {
    for (const value of [undefined, "", "off", "flags"]) expect(bridgeFallbackOn({ MCP_BRIDGE_FALLBACK: value })).toBe(false);
    expect(bridgeFallbackOn({ MCP_BRIDGE_FALLBACK: " On " })).toBe(true);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.1 — a call goes to the live bridge, not to a newer one gone silent", async () => {
    const h = harness();
    const app = await h.connect();
    await h.pass(30_000, [app]);
    const browser = await h.connect(); // newest sign-in, then silent (its computer stopped)
    await h.pass(SILENT_BRIDGE_MS + 15_000, [app]);
    const call = h.room.handleMcpRequest("query", {}, READ);
    await flush();
    expect(browser.calls()).toHaveLength(0);
    expect(app.calls()).toHaveLength(1);
    await h.answer(app, app.calls()[0].id, { rows: 1 });
    await expect(call).resolves.toEqual({ rows: 1 });
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.1 — both live: the newest signed-in serves, as before", async () => {
    const h = harness();
    const app = await h.connect();
    await h.pass(30_000, [app]);
    const browser = await h.connect();
    await h.pass(60_000, [app, browser]);
    void h.room.handleMcpRequest("query", {}, READ);
    await flush();
    expect(browser.calls()).toHaveLength(1);
    expect(app.calls()).toHaveLength(0);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.1 — all silent: the newest signed-in serves, as before", async () => {
    const h = harness();
    const app = await h.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    const browser = await h.connect();
    await vi.advanceTimersByTimeAsync(SILENT_BRIDGE_MS * 2);
    void h.room.handleMcpRequest("query", {}, READ);
    await flush();
    expect(browser.calls()).toHaveLength(1);
    expect(app.calls()).toHaveLength(0);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.2 — a read stuck on a bridge that went silent is re-sent once to the live one", async () => {
    const h = harness();
    const app = await h.connect();
    await h.pass(30_000, [app]);
    const browser = await h.connect();
    const call = settled(h.room.handleMcpRequest("query", { q: 1 }, READ));
    await flush();
    expect(browser.calls()).toHaveLength(1);
    // The browser never answers and never pings again; the app keeps pinging.
    await h.pass(SILENT_BRIDGE_MS + 15_000, [app]);
    expect(app.calls()).toHaveLength(1);
    const resent = app.calls()[0];
    expect(resent).toMatchObject({ method: "query", params: { q: 1 }, kaption: { resume: { kind: "retried" } } });
    expect(call.state).toBe("pending");
    await h.answer(app, resent.id, { rows: 2 });
    await flush();
    expect(call).toMatchObject({ state: "resolved", value: { rows: 2 } });
    // A late answer from the first bridge changes nothing, and nothing is sent a third time.
    await h.answer(browser, resent.id, { rows: 99 });
    await h.pass(60_000, [app]);
    expect(app.calls()).toHaveLength(1);
    expect(call.value).toEqual({ rows: 2 });
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.2 — a write stuck on a silent bridge is rejected well before 2 minutes, never sent twice", async () => {
    const h = harness();
    const app = await h.connect();
    await h.pass(30_000, [app]);
    const browser = await h.connect();
    const call = settled(h.room.handleMcpRequest("send_message", { to: "x" }, {}));
    await flush();
    await h.pass(SILENT_BRIDGE_MS + 15_000, [app]);
    expect(call).toMatchObject({ state: "rejected", value: expect.objectContaining({ message: "Extension disconnected" }) });
    expect(app.calls()).toHaveLength(0);
    expect(browser.calls()).toHaveLength(1);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.2 — a slow call on a live bridge is left alone", async () => {
    const h = harness();
    const app = await h.connect();
    await h.pass(30_000, [app]);
    const browser = await h.connect();
    const call = settled(h.room.handleMcpRequest("download_media", {}, READ));
    await flush();
    await h.pass(100_000, [app, browser]);
    expect(app.calls()).toHaveLength(0);
    expect(call.state).toBe("pending");
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.2 — no live bridge to move to: the call waits as before", async () => {
    const h = harness();
    const only = await h.connect();
    const call = settled(h.room.handleMcpRequest("query", {}, READ));
    await flush();
    await vi.advanceTimersByTimeAsync(SILENT_BRIDGE_MS + 30_000);
    expect(call.state).toBe("pending");
    expect(only.calls()).toHaveLength(1);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.3 — off: the newest signed-in bridge serves even when silent, and a stuck call waits", async () => {
    const h = harness({});
    const app = await h.connect();
    await h.pass(30_000, [app]);
    const browser = await h.connect();
    await h.pass(SILENT_BRIDGE_MS + 15_000, [app]);
    const call = settled(h.room.handleMcpRequest("query", {}, READ));
    await flush();
    expect(browser.calls()).toHaveLength(1);
    await h.pass(60_000, [app]);
    expect(app.calls()).toHaveLength(0);
    expect(call.state).toBe("pending");
    expect(browser.attachment.seenAt).toBeUndefined();
  });
});

describe("mcp-bridge-resume.RELAY_FALLBACK.4 — a \"from this computer\" item is looked for on the account's other bridges", () => {
  const NOT_FOUND = { code: -32001, message: "This message no longer exists. (reason: not-found)" };
  const fail = (h: ReturnType<typeof harness>, s: FakeSocket, id: number, error: unknown = NOT_FOUND) =>
    h.room.webSocketMessage(s as any, JSON.stringify({ jsonrpc: "2.0", id, error }));
  /** Edge scheduled the item; Kaption.app signed in later, so it serves the account's calls (the W4 case). */
  async function twoComputers(env?: Record<string, unknown>) {
    const h = harness(env);
    const edge = await h.connect();
    await h.pass(30_000, [edge]);
    const app = await h.connect();
    await h.pass(30_000, [edge, app]);
    return { h, edge, app };
  }

  it("mcp-bridge-resume.RELAY_FALLBACK.4 — get_scheduled_message: not-found on the serving app, found on Edge", async () => {
    const { h, edge, app } = await twoComputers();
    const call = h.room.handleMcpRequest("get_scheduled_message", { id: "8d3b6ba49c549e612c226273cb36b8ea", mode: "local" });
    await flush();
    expect(app.calls()).toHaveLength(1);
    await fail(h, app, app.calls()[0].id);
    await flush();
    expect(edge.calls()).toHaveLength(1);
    expect(edge.calls()[0]).toMatchObject({ method: "get_scheduled_message", params: { id: "8d3b6ba49c549e612c226273cb36b8ea" } });
    await h.answer(edge, edge.calls()[0].id, { scheduled_message: { status: "failed" } });
    await expect(call).resolves.toEqual({ scheduled_message: { status: "failed" } });
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.4 — a cancel by id (mode omitted) reaches the computer that holds it, once", async () => {
    const { h, edge, app } = await twoComputers();
    const call = h.room.handleMcpRequest("manage_scheduled_messages", { action: "cancel", id: "abcdef0123456789" });
    await flush();
    await fail(h, app, app.calls()[0].id);
    await flush();
    await h.answer(edge, edge.calls()[0].id, { cancelled: true });
    await expect(call).resolves.toEqual({ cancelled: true });
    expect(app.calls()).toHaveLength(1);
    expect(edge.calls()).toHaveLength(1);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.4 — not-found everywhere: the not-found stands, each bridge asked once", async () => {
    const { h, edge, app } = await twoComputers();
    const call = settled(h.room.handleMcpRequest("get_scheduled_message", { id: "abcdef0123456789", mode: "local" }));
    await flush();
    await fail(h, app, app.calls()[0].id);
    await flush();
    await fail(h, edge, edge.calls()[0].id);
    await flush();
    expect(call.state).toBe("rejected");
    expect(String((call.value as Error).message)).toMatch(/reason: not-found/);
    expect(app.calls()).toHaveLength(1);
    expect(edge.calls()).toHaveLength(1);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.4 — other refusals, bot items and list calls are never sent on", async () => {
    const { h, edge, app } = await twoComputers();
    const other = settled(h.room.handleMcpRequest("get_scheduled_message", { id: "abcdef0123456789", mode: "local" }));
    await flush();
    await fail(h, app, app.calls()[0].id, { code: -32602, message: "Sending is paused. (reason: paused)" });
    await flush();
    expect(other.state).toBe("rejected");
    const bot = settled(h.room.handleMcpRequest("get_scheduled_message", { id: "abcdef0123456789", mode: "bot" }));
    await flush();
    await fail(h, app, app.calls()[1].id);
    await flush();
    expect(bot.state).toBe("rejected");
    const list = settled(h.room.handleMcpRequest("manage_scheduled_messages", { action: "list", mode: "local" }));
    await flush();
    await fail(h, app, app.calls()[2].id);
    await flush();
    expect(list.state).toBe("rejected");
    expect(edge.calls()).toHaveLength(0);
  });

  it("mcp-bridge-resume.RELAY_FALLBACK.4 — MCP_BRIDGE_FALLBACK unset: the serving bridge's not-found is the answer, as before", async () => {
    const { h, edge, app } = await twoComputers({});
    const call = settled(h.room.handleMcpRequest("get_scheduled_message", { id: "abcdef0123456789", mode: "local" }));
    await flush();
    await fail(h, app, app.calls()[0].id);
    await flush();
    expect(call.state).toBe("rejected");
    expect(edge.calls()).toHaveLength(0);
  });
});
