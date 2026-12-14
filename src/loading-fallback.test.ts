/**
 * mcp.CLOUD_RELAY.21 (Kaption-AI monorepo kext/features/mcp/mcp.feature.yaml) — with MCP_LOADING_FALLBACK "on", a
 * read-only call its device answers "still loading" (history_loading) is asked once of the account's next signed-in
 * device; off (the default), the newest device's answer stands, as before.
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

import { isLoadingAnswer, loadingFallbackOn, RelayRoom } from "./relay-room";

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

function harness(env: Record<string, unknown> = { MCP_LOADING_FALLBACK: "on" }) {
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
  const answer = (s: FakeSocket, id: number, result: unknown) =>
    room.webSocketMessage(s as any, JSON.stringify({ jsonrpc: "2.0", id, result }));
  const fail = (s: FakeSocket, id: number, message: string) =>
    room.webSocketMessage(s as any, JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
  return { room, sockets, connect, answer, fail };
}

const flush = () => vi.advanceTimersByTimeAsync(1);
function settled<T>(p: Promise<T>) {
  const out: { state: "pending" | "resolved" | "rejected"; value?: unknown } = { state: "pending" };
  p.then((value) => Object.assign(out, { state: "resolved", value }), (value) => Object.assign(out, { state: "rejected", value }));
  return out;
}

const READ = { resume: { retry: true } };
const LOADING = {
  status: "history_loading",
  loading: ["contacts"],
  retry_after_seconds: 30,
  message: "Kaption is still loading this device's contacts after a restart. Try again in 30 seconds.",
};
const ANSWER = { contacts: [{ name: "Ana" }] };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mcp.CLOUD_RELAY.21 — a read answered 'still loading' asks the account's next device", () => {
  it("mcp.CLOUD_RELAY.21 — MCP_LOADING_FALLBACK is on only for 'on'; history_loading is the loading answer", () => {
    for (const value of [undefined, "", "off", "flags", "true"]) expect(loadingFallbackOn({ MCP_LOADING_FALLBACK: value })).toBe(false);
    expect(loadingFallbackOn({ MCP_LOADING_FALLBACK: " On " })).toBe(true);
    expect(isLoadingAnswer(LOADING)).toBe(true);
    for (const value of [null, undefined, "history_loading", ANSWER, { status: "ok" }]) expect(isLoadingAnswer(value)).toBe(false);
  });

  it("mcp.CLOUD_RELAY.21 — loading on the newest device: the next device's real answer is returned", async () => {
    const h = harness();
    const older = await h.connect();
    await vi.advanceTimersByTimeAsync(1000);
    const newer = await h.connect();
    const out = settled(h.room.handleMcpRequest("list_contacts", { query: "ana" }, READ));
    await flush();
    expect(newer.calls()).toHaveLength(1);
    expect(older.calls()).toHaveLength(0);

    await h.answer(newer, newer.calls()[0].id, LOADING);
    await flush();
    expect(out.state).toBe("pending");
    expect(older.calls()).toHaveLength(1);
    expect(older.calls()[0]).toMatchObject({ method: "list_contacts", params: { query: "ana" }, id: newer.calls()[0].id });

    await h.answer(older, older.calls()[0].id, ANSWER);
    await flush();
    expect(out).toEqual({ state: "resolved", value: ANSWER });
    expect(newer.calls()).toHaveLength(1); // the loading device is never asked again
  });

  it("mcp.CLOUD_RELAY.21 — the next device loading too: the first loading answer is returned", async () => {
    const h = harness();
    const older = await h.connect();
    await vi.advanceTimersByTimeAsync(1000);
    const newer = await h.connect();
    const out = settled(h.room.handleMcpRequest("query", { entity: "contacts" }, READ));
    await flush();
    const id = newer.calls()[0].id;
    await h.answer(newer, id, LOADING);
    await flush();
    await h.answer(older, id, { ...LOADING, loading: ["messages"] });
    await flush();
    expect(out).toEqual({ state: "resolved", value: LOADING });
    expect(newer.calls()).toHaveLength(1);
    expect(older.calls()).toHaveLength(1);
  });

  it("mcp.CLOUD_RELAY.21 — the next device failing (error or closing): the first loading answer is returned", async () => {
    const h = harness();
    const older = await h.connect();
    await vi.advanceTimersByTimeAsync(1000);
    const newer = await h.connect();
    const out = settled(h.room.handleMcpRequest("query", {}, READ));
    await flush();
    await h.answer(newer, newer.calls()[0].id, LOADING);
    await flush();
    await h.fail(older, older.calls()[0].id, "boom");
    await flush();
    expect(out).toEqual({ state: "resolved", value: LOADING });

    const out2 = settled(h.room.handleMcpRequest("query", {}, READ));
    await flush();
    await h.answer(newer, newer.calls()[1].id, LOADING);
    await flush();
    expect(older.calls()).toHaveLength(2);
    await h.room.webSocketClose(older as any);
    await flush();
    expect(out2).toEqual({ state: "resolved", value: LOADING });
  });

  it("mcp.CLOUD_RELAY.21 — a write is never sent to a second device", async () => {
    const h = harness();
    const older = await h.connect();
    await vi.advanceTimersByTimeAsync(1000);
    const newer = await h.connect();
    const out = settled(h.room.handleMcpRequest("send_message", { to: "x", text: "hi" }, {}));
    await flush();
    await h.answer(newer, newer.calls()[0].id, LOADING);
    await flush();
    expect(out).toEqual({ state: "resolved", value: LOADING });
    expect(older.calls()).toHaveLength(0);
  });

  it("mcp.CLOUD_RELAY.21 — one device signed in: its loading answer is returned at once", async () => {
    const h = harness();
    const only = await h.connect();
    const out = settled(h.room.handleMcpRequest("query", {}, READ));
    await flush();
    await h.answer(only, only.calls()[0].id, LOADING);
    await flush();
    expect(out).toEqual({ state: "resolved", value: LOADING });
    expect(only.calls()).toHaveLength(1);
  });

  it("mcp.CLOUD_RELAY.21 — switch off (unset): the newest device's loading answer stands, nothing else asked", async () => {
    for (const env of [{}, { MCP_LOADING_FALLBACK: "off" }]) {
      const h = harness(env);
      const older = await h.connect();
      await vi.advanceTimersByTimeAsync(1000);
      const newer = await h.connect();
      const out = settled(h.room.handleMcpRequest("query", {}, READ));
      await flush();
      await h.answer(newer, newer.calls()[0].id, LOADING);
      await flush();
      expect(out).toEqual({ state: "resolved", value: LOADING });
      expect(older.calls()).toHaveLength(0);
    }
  });

  it("mcp.CLOUD_RELAY.21 — a real first answer is returned without asking another device", async () => {
    const h = harness();
    const older = await h.connect();
    await vi.advanceTimersByTimeAsync(1000);
    const newer = await h.connect();
    const out = settled(h.room.handleMcpRequest("query", {}, READ));
    await flush();
    await h.answer(newer, newer.calls()[0].id, ANSWER);
    await flush();
    expect(out).toEqual({ state: "resolved", value: ANSWER });
    expect(older.calls()).toHaveLength(0);
  });
});
