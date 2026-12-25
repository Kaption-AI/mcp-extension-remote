/**
 * Claude and ChatGPT usage ledgers (spec mcp-usage-accounting).
 *
 * UsageLedger — one Durable Object per account (named `usage:<accountRef>`), SQLite storage. The single source of
 * truth for an account's usage: the relay writes every cloud tool call into it, the extension's local-hub counters
 * land in it, and the account's dashboard, a future limit and a future bill all read it (mcp-usage-accounting.STORE.1).
 * One object per account means every increment is serialized and exact (STORE.2) and an account can only ever read
 * its own rows (PRIVACY.3).
 *
 * UsageTotals — one Durable Object (named `global`) with the same counts summed over every account, without any
 * account or connection (PRIVACY.4), for the owner's aggregate view.
 *
 * Retention (RETAIN.1-3): hourly rows 45 days, daily rows ~13 months (400 days), local batch ids 40 days; a daily
 * alarm deletes older rows.
 */
import { DurableObject } from "cloudflare:workers";
import {
  DAY_MS,
  KALLY_CONNECTION,
  dayOf,
  hourOf,
  monthRange,
  type ConnectionRow,
  type DayRow,
  type UsageCell,
  type UsagePath,
} from "./usage";
import type { Env } from "./types";
import { knownClientId } from "./client";
import { UNCOUNTED_TOOLS } from "./weekly-usage";
import { accountRefsForPhone } from "./phone-alias";
import { OverageStore, type BillMark, type CycleOverage, type PlanOverage } from "./overage";
import { MeterStore, type Allowance, type HoldInput, type LeaseAnswer, type LeaseRequest, type Peek, type Reservation } from "./meter";
import {
  countWindow,
  currentWindow,
  fetchPlan,
  planFresh,
  shadowOf,
  windowRange,
  type LedgerPlan,
  type PlanTier,
  type PendingCounts,
  type ShadowWindow,
  type WindowCount,
  type WindowKind,
  type WindowRange,
  type WindowRow,
  judgedRange,
} from "./ledger-windows";
import { creditsOf, reservationCredits } from "./credits";
import {
  GroupAdminStore,
  isBusinessPlanTier,
  type GroupAdminBreakerInfo,
  type GroupAdminCheckResult,
  type GroupAdminRiskLevel,
  type GroupAdminStateSnapshot,
} from "./group-admin";

export const HOURLY_RETENTION_DAYS = 45;
export const DAILY_RETENTION_DAYS = 400;
export const BATCH_RETENTION_DAYS = 40;
export const ACTIVE_RETENTION_DAYS = 45;

/** The part of Durable Object SQLite storage the ledgers use (node:sqlite stands in for it in tests). */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

const LEDGER_SCHEMA = [
  // connections-none.STORE.1 — one row: when the account was last seen with no connection, and when one was last made.
  `CREATE TABLE IF NOT EXISTS conn_none (id INTEGER PRIMARY KEY, none_at INTEGER NOT NULL, made_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS usage_hour (
     hour INTEGER NOT NULL, path TEXT NOT NULL, conn TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL,
     outcome TEXT NOT NULL, latency TEXT NOT NULL, calls INTEGER NOT NULL, repeats INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (hour, path, conn, tool, kind, outcome, latency)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS usage_day (
     day TEXT NOT NULL, path TEXT NOT NULL, conn TEXT NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL,
     outcome TEXT NOT NULL, calls INTEGER NOT NULL, repeats INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, path, conn, tool, kind, outcome)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS conn (
     id TEXT PRIMARY KEY, path TEXT NOT NULL, app TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS batch (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  // mcp-usage-ledger.PLAN.4 — the last plan answer rest-api gave this account (one row).
  `CREATE TABLE IF NOT EXISTS plan_cache (
     id INTEGER PRIMARY KEY CHECK (id = 1), fetched_at INTEGER NOT NULL, ttl_s INTEGER NOT NULL, tier TEXT NOT NULL,
     period TEXT, lim INTEGER, pool_ref TEXT, pool_numbers INTEGER, enforced_by TEXT NOT NULL)`,
  // mcp-usage-ledger.SHADOW.1, SHADOW.3 — when a window's count first passed the plan's limit (no call data).
  `CREATE TABLE IF NOT EXISTS shadow_window (win TEXT PRIMARY KEY, lim INTEGER NOT NULL, crossed_at INTEGER NOT NULL)`,
  // mcp-usage-ledger.SINGLE.2, SINGLE.4, SINGLE.6, IDEMPOTENCY.1-4 — one row per reserved action id: state 1 = pending
  // (counted, its record not here yet), 2 = recorded (its call is in the cells), 0 = given back. Only the opaque id, its
  // road and when: nothing about the call (PRIVACY).
  `CREATE TABLE IF NOT EXISTS use_reserve (id TEXT PRIMARY KEY, path TEXT NOT NULL, at INTEGER NOT NULL, live INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS use_reserve_at ON use_reserve (at)`,
];

/**
 * mcp-local-hub-growth.CLIENT.8 — columns added to conn after it shipped (ALTER fails harmlessly when present, so an
 * existing ledger upgrades on its next start). A connection without a client yet reads as "unknown".
 */
const CONN_COLUMNS = [`ALTER TABLE conn ADD COLUMN client TEXT`];

/** mcp-usage-ledger.SINGLE.3 — columns added to plan_cache after it shipped (ALTER is a no-op error when present). */
const PLAN_COLUMNS = [
  `ALTER TABLE plan_cache ADD COLUMN enforce INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE plan_cache ADD COLUMN message TEXT`,
  `ALTER TABLE plan_cache ADD COLUMN lang TEXT`,
  // mcp-usage-ledger.KALLY_COUNT.2 — rest-api's kally_counts (0 = Kally's data calls are recorded, not counted).
  `ALTER TABLE plan_cache ADD COLUMN kally_counts INTEGER NOT NULL DEFAULT 0`,
  // mcp-overage-billing.LEDGER.1 — the plan's postpaid overage (JSON), or null.
  `ALTER TABLE plan_cache ADD COLUMN overage TEXT`,
  // mcp-usage-ledger.CREDITS.1-2 — the plan's unit ("credits", or null: actions) and its since day (epoch ms).
  `ALTER TABLE plan_cache ADD COLUMN unit TEXT`,
  `ALTER TABLE plan_cache ADD COLUMN since INTEGER`,
  // mcp-billing-notice.CREDITS.1 — the account's upgrade link.
  `ALTER TABLE plan_cache ADD COLUMN plans_url TEXT`,
];

/** mcp-usage-ledger.CREDITS.4 — a reservation's credits (rows from before it count 1, as they did). */
const RESERVE_COLUMNS = [`ALTER TABLE use_reserve ADD COLUMN credits INTEGER NOT NULL DEFAULT 1`];

/** mcp-usage-ledger.IDEMPOTENCY.4 — reservations are kept 40 days. */
export const RESERVE_RETENTION_DAYS = 40;

/** mcp-usage-ledger.SINGLE.6 — what one reservation asks. */
export interface UseRequest {
  change: "reserve" | "refund";
  path: UsagePath;
  /** Opaque action ids (already prefixed by road, e.g. local:<id>); a repeated id is counted once. */
  actionIds?: string[];
  /** Without ids: this many anonymous uses. */
  count?: number;
  /** null: no limit (counted, never refused). */
  limit: number | null;
  enforce: boolean;
  /** mcp-usage-ledger.SINGLE.14 — counted actions of the account's other written form this week. */
  offset?: number;
  /** mcp-overage-billing.LEDGER.1 — the window the limit is for (default the week). */
  period?: WindowKind;
  /** mcp-overage-billing.LEDGER.2-3 — past the limit, extra actions within this cap run and are recorded. */
  overage?: PlanOverage | null;
  /** mcp-usage-ledger.CREDITS.5 — "credits": the limit and `used` are credits (absent: calls, as before). */
  unit?: "credits" | "actions";
  /** mcp-usage-ledger.CREDITS.2 — the window is judged from this UTC midnight (epoch ms) when inside it. */
  since?: number | null;
  /** mcp-usage-ledger.CREDITS.4 — the credits of each reservation (default 1). */
  credits?: number;
}

export interface UseAnswer {
  ok: boolean;
  counted: number;
  duplicates: number;
  refunded: number;
  /** This week's counted actions after the change (the other form's included). */
  used: number;
  limit: number | null;
  left: number | null;
  resetsAt: string;
  /** mcp-overage-billing.LEDGER.2 — how many of these reservations were recorded as extra actions. */
  overage?: number;
  /** mcp-overage-billing.LEDGER.3 — why a reservation was refused: the plan's number, or the overage cap. */
  reason?: "limit" | "cap";
}

/** connections-none.STORE.2 — how long "nothing connected" is believed. */
export const NONE_TTL_MS = DAY_MS;
/** connections-none.STORE.3 — KV can miss a new connection for a while, so an empty list proves nothing this soon after one. */
export const NONE_GUARD_MS = 10 * 60_000;

/** The ledger's storage logic, independent of the Durable Object runtime. */
export class LedgerStore {
  /** mcp-overage-billing.LEDGER — extra actions and bill marks, in the same storage (same transactions). */
  readonly overage: OverageStore;

  constructor(private sql: SqlLike) {
    this.overage = new OverageStore(sql);
    for (const statement of LEDGER_SCHEMA) sql.exec(statement);
    for (const statement of [...PLAN_COLUMNS, ...CONN_COLUMNS, ...RESERVE_COLUMNS]) {
      try {
        sql.exec(statement);
      } catch {
        // already there
      }
    }
  }

  /** mcp-usage-accounting.STORE.2 — adds the cells; the caller runs it inside one transaction. */
  add(cells: UsageCell[], now: number): void {
    for (const c of cells) {
      if (!(c.calls > 0)) continue;
      this.sql.exec(
        `INSERT INTO usage_hour (hour, path, conn, tool, kind, outcome, latency, calls, repeats)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (hour, path, conn, tool, kind, outcome, latency)
         DO UPDATE SET calls = calls + excluded.calls, repeats = repeats + excluded.repeats`,
        c.hour, c.path, c.connection, c.tool, c.kind, c.outcome, c.latency, c.calls, c.repeats,
      );
      this.sql.exec(
        `INSERT INTO usage_day (day, path, conn, tool, kind, outcome, calls, repeats)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, path, conn, tool, kind, outcome)
         DO UPDATE SET calls = calls + excluded.calls, repeats = repeats + excluded.repeats`,
        dayOf(c.hour), c.path, c.connection, c.tool, c.kind, c.outcome, c.calls, c.repeats,
      );
      const seen = Math.min(now, c.hour + 3_599_999);
      this.sql.exec(
        // mcp-local-hub-growth.CLIENT.8 — a cell that knows its client sets it; one that doesn't leaves it.
        `INSERT INTO conn (id, path, app, first_at, last_at, client) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET app = excluded.app, last_at = MAX(last_at, excluded.last_at),
           first_at = MIN(first_at, excluded.first_at), client = COALESCE(excluded.client, conn.client)`,
        c.connection, c.path, c.app, seen, seen, c.client ?? null,
      );
    }
  }

  private connNone(): { noneAt: number; madeAt: number } {
    const row = this.sql.exec(`SELECT none_at, made_at FROM conn_none WHERE id = 1`).toArray()[0];
    return { noneAt: Number(row?.none_at) || 0, madeAt: Number(row?.made_at) || 0 };
  }

  private setConnNone(noneAt: number, madeAt: number): void {
    this.sql.exec(
      `INSERT INTO conn_none (id, none_at, made_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET none_at = excluded.none_at, made_at = excluded.made_at`,
      noneAt, madeAt,
    );
  }

  /** connections-none.STORE.2, STORE.4 — a recent "none", with no cloud call recorded since. */
  nothingConnected(now: number): boolean {
    const { noneAt } = this.connNone();
    if (!noneAt || now - noneAt >= NONE_TTL_MS) return false;
    return this.sql.exec(`SELECT 1 AS x FROM conn WHERE path = 'cloud' AND last_at >= ? LIMIT 1`, noneAt).toArray().length === 0;
  }

  /** connections-none.STORE.3 — an empty list asked for at `askedAt`; ignored when a connection was made around then. */
  noteNothingConnected(askedAt: number): void {
    const { madeAt } = this.connNone();
    if (madeAt && askedAt - madeAt < NONE_GUARD_MS) return;
    this.setConnNone(askedAt, madeAt);
  }

  /** connections-none.CONNECT.1 */
  noteConnectionMade(now: number): void {
    this.setConnNone(0, now);
  }

  /** mcp-usage-accounting.LOCAL.6 — true the first time a batch id is seen (and remembers it). */
  claimBatch(batchId: string, now: number): boolean {
    if (this.sql.exec(`SELECT 1 AS x FROM batch WHERE id = ?`, batchId).toArray().length > 0) return false;
    this.sql.exec(`INSERT INTO batch (id, at) VALUES (?, ?)`, batchId, now);
    return true;
  }

  /** The month's daily rows, with each row's app (from its connection). */
  monthRows(month: string): DayRow[] {
    const range = monthRange(month);
    if (!range) return [];
    return this.sql
      .exec(
        `SELECT d.day AS day, d.path AS path, d.conn AS connection, COALESCE(c.app, 'Other') AS app,
                COALESCE(c.client, 'unknown') AS client, d.tool AS tool,
                d.kind AS kind, d.outcome AS outcome, d.calls AS calls, d.repeats AS repeats
         FROM usage_day d LEFT JOIN conn c ON c.id = d.conn
         WHERE d.day >= ? AND d.day < ?`,
        dayOf(range.from), dayOf(range.to),
      )
      .toArray()
      .map((r) => ({
        day: String(r.day),
        path: r.path as UsagePath,
        connection: String(r.connection),
        app: String(r.app),
        client: knownClientId(r.client) ?? "unknown",
        tool: String(r.tool),
        kind: String(r.kind),
        outcome: r.outcome as DayRow["outcome"],
        calls: Number(r.calls),
        repeats: Number(r.repeats),
      }));
  }

  connections(): ConnectionRow[] {
    return this.sql
      .exec(`SELECT id, path, app, last_at FROM conn`)
      .toArray()
      .map((r) => ({ id: String(r.id), path: r.path as UsagePath, app: String(r.app), lastAt: Number(r.last_at) }));
  }

  /** The first day this ledger has any row for, or null. */
  since(): string | null {
    const row = this.sql.exec(`SELECT MIN(day) AS day FROM usage_day`).toArray()[0];
    return row?.day ? String(row.day) : null;
  }

  /** Hourly cells of a time range — for the owner's investigation tools and tests. */
  hours(from: number, to: number): Record<string, unknown>[] {
    return this.sql
      .exec(
        `SELECT h.hour AS hour, h.path AS path, h.conn AS connection, COALESCE(c.app, 'Other') AS app, h.tool AS tool,
                h.kind AS kind, h.outcome AS outcome, h.latency AS latency, h.calls AS calls, h.repeats AS repeats
         FROM usage_hour h LEFT JOIN conn c ON c.id = h.conn WHERE h.hour >= ? AND h.hour < ? ORDER BY h.hour`,
        from, to,
      )
      .toArray();
  }

  /** mcp-usage-ledger.MODEL.3-4 — a window's daily rows grouped by road, tool and outcome. */
  windowRows(range: WindowRange): WindowRow[] {
    return this.sql
      .exec(
        // mcp-usage-ledger.CREDITS.3 — grouped by kind too, so each row can be weighed in credits.
        `SELECT path, tool, kind, outcome, (conn = ?) AS kally, SUM(calls) AS calls FROM usage_day WHERE day >= ? AND day < ?
         GROUP BY path, tool, kind, outcome, (conn = ?)`,
        KALLY_CONNECTION, dayOf(range.from), dayOf(range.to), KALLY_CONNECTION,
      )
      .toArray()
      .map((r) => ({ path: r.path as UsagePath, tool: String(r.tool), kind: String(r.kind ?? ""), outcome: String(r.outcome), calls: Number(r.calls), kally: Number(r.kally) === 1 }));
  }

  /** mcp-usage-ledger.SINGLE.2 — reservations made in the window still waiting for their record, per road. */
  pending(range: { from: number; to: number }): PendingCounts {
    const out: PendingCounts = {};
    for (const r of this.sql
      .exec(`SELECT path, COUNT(*) AS n FROM use_reserve WHERE live = 1 AND at >= ? AND at < ? GROUP BY path`, range.from, range.to)
      .toArray()) {
      out[r.path as UsagePath] = Number(r.n);
    }
    return out;
  }

  /** mcp-usage-ledger.CREDITS.4 — the credits of the window's reservations still waiting for their record. */
  pendingCredits(range: { from: number; to: number }): number {
    const r = this.sql
      .exec(`SELECT COALESCE(SUM(credits), 0) AS c FROM use_reserve WHERE live = 1 AND at >= ? AND at < ?`, range.from, range.to)
      .toArray()[0];
    return Number(r?.c ?? 0);
  }

  windowCount(range: WindowRange): WindowCount {
    return countWindow(range, this.windowRows(range), this.pending(range), this.kallyCounts(), this.pendingCredits(range));
  }

  /**
   * mcp-usage-ledger.KALLY_COUNT.2-3 — whether Kally's data calls count for this account: only while the cached plan
   * says so (KALLY_COUNTS_MCP on for the phone). No plan cached, or an older rest-api: not counted.
   */
  kallyCounts(): boolean {
    return this.plan()?.plan.kallyCounts === true;
  }

  /**
   * mcp-usage-ledger.SINGLE.4, SINGLE.6, IDEMPOTENCY.1-2 — reserve (all or nothing; a live id is a duplicate; past the
   * limit nothing is counted when enforced) or give back (only live reservations of those ids, or `count` anonymous ones
   * of the road this week). The caller runs it inside one transaction.
   */
  use(req: UseRequest, now: number): UseAnswer {
    const week = currentWindow("week", now);
    // mcp-overage-billing.LEDGER.1 — a month plan (Pro, Business) with overage is judged on its month.
    // mcp-usage-ledger.CREDITS.2 — judged from the since day when it falls inside the window.
    const win = judgedRange(req.period === "month" ? currentWindow("month", now) : week, req.since);
    const resetsAt = new Date(win.to).toISOString();
    const offset = Math.max(0, Math.floor(req.offset ?? 0));
    // mcp-usage-ledger.CREDITS.5 — a credits plan judges credits; an older caller (no unit) calls.
    const inCredits = req.unit === "credits";
    const each = inCredits ? reservationCredits(req.credits) : 1;
    const usedOf = (c: WindowCount) => (inCredits ? c.credits : c.counted);
    const answer = (ok: boolean, counted: number, duplicates: number, refunded: number, extra: { overage?: number; reason?: "limit" | "cap" } = {}): UseAnswer => {
      const used = usedOf(this.windowCount(win)) + offset;
      return { ok, counted, duplicates, refunded, used, limit: req.limit, left: req.limit === null ? null : Math.max(0, req.limit - used), resetsAt, ...extra };
    };
    const ids = req.actionIds?.length ? [...new Set(req.actionIds)] : null;
    if (req.change === "refund") {
      let refunded = 0;
      if (ids) {
        for (const id of ids) {
          // A recorded call that failed was recorded as failed (not counted): giving it back changes nothing either.
          const live = this.sql.exec(`SELECT 1 AS x FROM use_reserve WHERE id = ? AND live > 0`, id).toArray().length > 0;
          if (!live) continue;
          this.sql.exec(`UPDATE use_reserve SET live = 0 WHERE id = ?`, id);
          // mcp-overage-billing.LEDGER.4 — never billed.
          this.overage.refund(id);
          refunded++;
        }
      } else {
        const n = Math.max(1, Math.floor(req.count ?? 1));
        const rows = this.sql
          .exec(`SELECT id FROM use_reserve WHERE live > 0 AND path = ? AND id LIKE 'anon:%' AND at >= ? ORDER BY at DESC LIMIT ?`, req.path, week.from, n)
          .toArray();
        for (const r of rows) {
          this.sql.exec(`UPDATE use_reserve SET live = 0 WHERE id = ?`, String(r.id));
          this.overage.refund(String(r.id));
        }
        refunded = rows.length;
      }
      return answer(true, 0, 0, refunded);
    }
    let fresh: string[];
    if (ids) {
      fresh = ids.filter((id) => this.sql.exec(`SELECT 1 AS x FROM use_reserve WHERE id = ? AND live > 0`, id).toArray().length === 0);
    } else {
      const n = Math.max(1, Math.floor(req.count ?? 1));
      fresh = Array.from({ length: n }, () => `anon:${req.path}:${crypto.randomUUID()}`);
    }
    const duplicates = ids ? ids.length - fresh.length : 0;
    if (fresh.length === 0) return answer(true, 0, duplicates, 0);
    let extra: string[] = [];
    if (req.enforce && req.limit !== null) {
      // SINGLE.2 — the window's count with these reservations added (the other written form's included, SINGLE.14).
      const after = usedOf(this.windowCount(win)) + fresh.length * each + offset;
      if (after > req.limit) {
        // mcp-overage-billing.LEDGER.2-3 — past the number: the last ones are extra actions, within the cap or none.
        if (!req.overage) return answer(false, 0, duplicates, 0, { reason: "limit" });
        // mcp-usage-ledger.CREDITS.5 — in credits, each reservation that passes the number is one extra action.
        const over = Math.min(fresh.length, each > 0 ? Math.ceil((after - req.limit) / each) : 0);
        if (!this.overage.room(req.overage, over, now)) return answer(false, 0, duplicates, 0, { reason: "cap" });
        extra = fresh.slice(fresh.length - over);
      }
    }
    for (const id of fresh) {
      this.sql.exec(
        `INSERT INTO use_reserve (id, path, at, live, credits) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (id) DO UPDATE SET path = excluded.path, at = excluded.at, live = 1, credits = excluded.credits`,
        id, req.path, now, each,
      );
    }
    if (extra.length && req.overage) this.overage.add(extra, req.overage, now);
    return answer(true, fresh.length, duplicates, 0, req.overage ? { overage: extra.length } : {});
  }

  /** mcp-usage-ledger.SINGLE.2 — a cloud call's reservation becomes recorded with its cell (same transaction). */
  settleReservation(id: string): void {
    this.sql.exec(`UPDATE use_reserve SET live = 2 WHERE id = ? AND live = 1`, id);
    this.overage.settle(id);
  }

  /**
   * mcp-usage-ledger.SINGLE.2 — a device batch carries every call the device finished before it was sent, so the
   * device roads' pending reservations made before now are recorded by it (Kally rows are never reserved).
   */
  settleDeviceRoads(paths: UsagePath[], now: number): void {
    for (const path of new Set(paths)) {
      if (path === "cloud") continue;
      this.sql.exec(`UPDATE use_reserve SET live = 2 WHERE live = 1 AND path = ? AND at <= ?`, path, now);
      this.overage.settleRoad(path, now);
    }
  }

  /** mcp-usage-ledger.PLAN.4 — the cached plan and when it was fetched, or null. */
  plan(): { plan: LedgerPlan; fetchedAt: number } | null {
    const r = this.sql.exec(`SELECT * FROM plan_cache WHERE id = 1`).toArray()[0];
    if (!r) return null;
    return {
      fetchedAt: Number(r.fetched_at),
      plan: {
        tier: String(r.tier) as PlanTier,
        period: r.period === "week" || r.period === "month" ? (r.period as WindowKind) : null,
        limit: r.lim === null || r.lim === undefined ? null : Number(r.lim),
        pool: r.pool_ref ? { ref: String(r.pool_ref), numbers: Number(r.pool_numbers ?? 1) } : null,
        enforcedBy: (String(r.enforced_by) as LedgerPlan["enforcedBy"]) || "none",
        ttlSeconds: Number(r.ttl_s),
        enforce: Number(r.enforce ?? 0) === 1,
        message: r.message ? String(r.message) : null,
        lang: r.lang ? String(r.lang) : null,
        plansUrl: r.plans_url ? String(r.plans_url) : null,
        kallyCounts: Number(r.kally_counts ?? 0) === 1,
        overage: overageFromCache(r.overage),
        unit: r.unit === "credits" ? "credits" : "actions",
        since: r.since === null || r.since === undefined ? null : Number(r.since),
      },
    };
  }

  setPlan(plan: LedgerPlan, now: number): void {
    this.sql.exec(
      `INSERT INTO plan_cache (id, fetched_at, ttl_s, tier, period, lim, pool_ref, pool_numbers, enforced_by, enforce, message, lang, kally_counts, overage, unit, since, plans_url)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET fetched_at = excluded.fetched_at, ttl_s = excluded.ttl_s, tier = excluded.tier,
         period = excluded.period, lim = excluded.lim, pool_ref = excluded.pool_ref, pool_numbers = excluded.pool_numbers,
         enforced_by = excluded.enforced_by, enforce = excluded.enforce, message = excluded.message, lang = excluded.lang,
         kally_counts = excluded.kally_counts, overage = excluded.overage, unit = excluded.unit, since = excluded.since,
         plans_url = excluded.plans_url`,
      now, plan.ttlSeconds, plan.tier, plan.period, plan.limit, plan.pool?.ref ?? null, plan.pool?.numbers ?? null, plan.enforcedBy,
      plan.enforce ? 1 : 0, plan.message ?? null, plan.lang ?? null, plan.kallyCounts ? 1 : 0, plan.overage ? JSON.stringify(plan.overage) : null,
      plan.unit === "credits" ? "credits" : null, plan.since ?? null, plan.plansUrl ?? null,
    );
  }

  /** mcp-usage-ledger.SHADOW.1 — the first time a window passed its limit is kept (later ones are ignored). */
  markCrossed(kind: WindowKind, period: string, limit: number, at: number): void {
    this.sql.exec(`INSERT OR IGNORE INTO shadow_window (win, lim, crossed_at) VALUES (?, ?, ?)`, `${kind}:${period}`, limit, at);
  }

  crossedAt(kind: WindowKind, period: string): number | null {
    const r = this.sql.exec(`SELECT crossed_at FROM shadow_window WHERE win = ?`, `${kind}:${period}`).toArray()[0];
    return r ? Number(r.crossed_at) : null;
  }

  /** mcp-usage-accounting.RETAIN.1-3, mcp-usage-ledger.RETAIN.2 */
  prune(now: number): void {
    this.sql.exec(`DELETE FROM shadow_window WHERE crossed_at < ?`, now - DAILY_RETENTION_DAYS * DAY_MS);
    this.sql.exec(`DELETE FROM usage_hour WHERE hour < ?`, now - HOURLY_RETENTION_DAYS * DAY_MS);
    this.sql.exec(`DELETE FROM usage_day WHERE day < ?`, dayOf(now - DAILY_RETENTION_DAYS * DAY_MS));
    this.sql.exec(`DELETE FROM batch WHERE at < ?`, now - BATCH_RETENTION_DAYS * DAY_MS);
    this.sql.exec(`DELETE FROM use_reserve WHERE at < ?`, now - RESERVE_RETENTION_DAYS * DAY_MS);
    this.sql.exec(`DELETE FROM conn WHERE last_at < ?`, now - DAILY_RETENTION_DAYS * DAY_MS);
    this.overage.prune(now);
  }
}

/** The cached plan's overage (JSON written by setPlan), or null. */
function overageFromCache(raw: unknown): PlanOverage | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const o = JSON.parse(raw);
    return o && Number.isInteger(o.priceMc) && Number.isInteger(o.capMc) && Number.isInteger(o.anchorMs)
      ? { priceMc: o.priceMc, capMc: o.capMc, anchorMs: o.anchorMs, message: typeof o.message === "string" ? o.message : null }
      : null;
  } catch {
    return null;
  }
}

const TOTALS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS total_day (
     day TEXT NOT NULL, path TEXT NOT NULL, app TEXT NOT NULL, tool TEXT NOT NULL, outcome TEXT NOT NULL,
     calls INTEGER NOT NULL, repeats INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, path, app, tool, outcome)) WITHOUT ROWID`,
  // A truncated tag of the account (itself an HMAC), only to count distinct accounts per day and app.
  `CREATE TABLE IF NOT EXISTS active_day (
     day TEXT NOT NULL, app TEXT NOT NULL, acct TEXT NOT NULL, PRIMARY KEY (day, app, acct)) WITHOUT ROWID`,
];

export interface TotalsRow {
  day: string;
  path: UsagePath;
  app: string;
  tool: string;
  outcome: string;
  calls: number;
  repeats: number;
}

/** The global totals' storage logic (no account, no connection). */
export class TotalsStore {
  constructor(private sql: SqlLike) {
    for (const statement of TOTALS_SCHEMA) sql.exec(statement);
  }

  add(cells: UsageCell[], accountTag: string): void {
    for (const c of cells) {
      if (!(c.calls > 0)) continue;
      const day = dayOf(c.hour);
      this.sql.exec(
        `INSERT INTO total_day (day, path, app, tool, outcome, calls, repeats) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, path, app, tool, outcome)
         DO UPDATE SET calls = calls + excluded.calls, repeats = repeats + excluded.repeats`,
        day, c.path, c.app, c.tool, c.outcome, c.calls, c.repeats,
      );
      this.sql.exec(`INSERT OR IGNORE INTO active_day (day, app, acct) VALUES (?, ?, ?)`, day, c.app, accountTag);
    }
  }

  report(fromDay: string, toDay: string): { rows: TotalsRow[]; accounts: { day: string; app: string; accounts: number }[] } {
    const rows = this.sql
      .exec(
        `SELECT day, path, app, tool, outcome, calls, repeats FROM total_day WHERE day >= ? AND day < ? ORDER BY day`,
        fromDay, toDay,
      )
      .toArray()
      .map((r) => ({
        day: String(r.day),
        path: r.path as UsagePath,
        app: String(r.app),
        tool: String(r.tool),
        outcome: String(r.outcome),
        calls: Number(r.calls),
        repeats: Number(r.repeats),
      }));
    const accounts = this.sql
      .exec(
        `SELECT day, app, COUNT(*) AS n FROM active_day WHERE day >= ? AND day < ? GROUP BY day, app ORDER BY day`,
        fromDay, toDay,
      )
      .toArray()
      .map((r) => ({ day: String(r.day), app: String(r.app), accounts: Number(r.n) }));
    return { rows, accounts };
  }

  prune(now: number): void {
    this.sql.exec(`DELETE FROM total_day WHERE day < ?`, dayOf(now - DAILY_RETENTION_DAYS * DAY_MS));
    this.sql.exec(`DELETE FROM active_day WHERE day < ?`, dayOf(now - ACTIVE_RETENTION_DAYS * DAY_MS));
  }
}

interface DoState {
  storage: {
    sql: SqlLike;
    transactionSync<T>(fn: () => T): T;
    getAlarm(): Promise<number | null>;
    setAlarm(at: number): Promise<void>;
  };
  waitUntil(promise: Promise<unknown>): void;
}

async function ensureDailyAlarm(state: DoState, now: number): Promise<void> {
  if ((await state.storage.getAlarm()) == null) await state.storage.setAlarm(now + DAY_MS);
}

export class UsageLedger extends DurableObject<Env> {
  private store: LedgerStore;
  private meter: MeterStore;
  private groupAdmin: GroupAdminStore;
  private state: DoState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.state = ctx as unknown as DoState;
    this.store = new LedgerStore(this.state.storage.sql);
    this.meter = new MeterStore(this.state.storage.sql, () => this.store.kallyCounts());
    this.groupAdmin = new GroupAdminStore(this.state.storage.sql);
  }

  /**
   * business-plans.MCP_LEDGER.4, MCP_LEDGER.12 — one slot for a call, decided and taken in one transaction (stale
   * local holds are recorded first, so the count is what it will be).
   */
  async meterReserve(input: HoldInput, now = Date.now()): Promise<Reservation> {
    return this.state.storage.transactionSync(() => {
      const stale = this.meter.sweep(now);
      if (stale.length) this.store.add(stale, now);
      return this.meter.reserve(input, now);
    });
  }

  /** business-plans.MCP_LEDGER.3 */
  async meterSetAllowance(a: Allowance, now = Date.now()): Promise<void> {
    this.meter.setAllowance(a, now);
  }

  /** business-plans.MCP_LEDGER.5, MCP_ASYNC.2 — with the headroom the charge answer showed. */
  async meterCharged(actionId: string, headroomMc?: number | null, now = Date.now()): Promise<void> {
    this.meter.markCharged(actionId);
    if (headroomMc !== undefined) this.meter.setHeadroom(headroomMc, now);
  }

  /** business-plans.MCP_LEDGER.6-7, MCP_ASYNC.6 */
  async meterDrop(actionId: string, headroomMc?: number | null, now = Date.now()): Promise<{ charged: boolean } | null> {
    if (headroomMc !== undefined) this.meter.setHeadroom(headroomMc, now);
    return this.meter.drop(actionId);
  }

  /** business-plans.MCP_ASYNC.2 — a session's view, without taking a slot (stale local holds recorded first). */
  async meterPeek(now = Date.now()): Promise<Peek> {
    return this.state.storage.transactionSync(() => {
      const stale = this.meter.sweep(now);
      if (stale.length) this.store.add(stale, now);
      return this.meter.peek(now);
    });
  }

  /** business-plans.MCP_ASYNC.8, .14 — after a background charge. */
  async meterAfterCharge(actionId: string, headroomMc: number | null | undefined, uncharged: boolean, now = Date.now()): Promise<void> {
    this.state.storage.transactionSync(() => {
      if (headroomMc !== undefined) this.meter.setHeadroom(headroomMc, now);
      if (uncharged) this.meter.markUncharged(actionId, now);
    });
  }

  /** business-plans.MCP_ASYNC.10-15 — one lease request (settles, then the lease topped up or closed). */
  async meterLease(req: LeaseRequest, now = Date.now(), accountTag = ""): Promise<LeaseAnswer> {
    let added: UsageCell[] = [];
    const answer = this.state.storage.transactionSync(() => {
      const stale = this.meter.sweep(now);
      if (stale.length) this.store.add(stale, now);
      return this.meter.lease(req, now, (cells) => {
        this.store.add(cells, now);
        added = cells;
      });
    });
    const totals = this.env.USAGE_TOTALS;
    if (added.length && totals) {
      this.state.waitUntil(totalsFor(this.env, accountTag).add(added, accountTag.slice(0, 16)).catch(() => undefined));
    }
    return answer;
  }

  /**
   * business-plans.MCP_LEDGER.12 — a metered local call finished: its hold goes and the call is recorded (as the hold
   * says: tool, kind, app) in one transaction. null when there was no hold (already settled or swept).
   */
  async meterSettle(
    actionId: string,
    outcome: UsageCell["outcome"],
    latency: UsageCell["latency"],
    accountTag: string,
  ): Promise<{ charged: boolean } | null> {
    const now = Date.now();
    let cell: UsageCell | null = null;
    const hold = this.state.storage.transactionSync(() => {
      const h = this.meter.settle(actionId);
      if (!h) return null;
      cell = { hour: hourOf(now), path: h.path, connection: h.conn, app: h.app, tool: h.tool, kind: h.kind, outcome, latency, calls: 1, repeats: 0 };
      this.store.add([cell], now);
      return h;
    });
    const totals = this.env.USAGE_TOTALS;
    if (cell && totals) {
      this.state.waitUntil(
        totalsFor(this.env, accountTag).add([cell], accountTag.slice(0, 16)).catch(() => undefined),
      );
    }
    return hold ? { charged: hold.charged } : null;
  }

  /** business-plans.MCP_LEDGER.11 — the cached allowance (the meter's "not metered" answer carries its ttl). */
  async meterAllowance(now = Date.now()): Promise<Allowance | null> {
    return this.meter.allowance(now);
  }

  /**
   * mcp-usage-accounting.RECORD.1, LOCAL.6 — adds cells (one call, or a local batch). With a batch id, a batch seen
   * before is not added again. `accountTag` feeds the global totals' distinct-account count. With `settle`, the
   * metered call's hold goes away in the same transaction (business-plans.MCP_LEDGER.8) and is answered back.
   */
  async record(
    cells: UsageCell[],
    options: { batchId?: string; accountTag?: string; settle?: string; uncharged?: string; reservation?: string; deviceBatch?: boolean } = {},
  ): Promise<{ accepted: number; duplicate: boolean; settled?: { charged: boolean } | null }> {
    const now = Date.now();
    let settled: { charged: boolean } | null = null;
    const accepted = this.state.storage.transactionSync(() => {
      if (options.batchId && !this.store.claimBatch(options.batchId, now)) return -1;
      // mcp-usage-ledger.SINGLE.2 — the call's reservation is now in the cells (cloud: by id; a device batch: its roads).
      if (options.reservation) this.store.settleReservation(options.reservation);
      if (options.deviceBatch) this.store.settleDeviceRoads(cells.filter((c) => c.connection !== KALLY_CONNECTION).map((c) => c.path), now);
      if (options.settle) {
        const hold = this.meter.settle(options.settle);
        settled = hold ? { charged: hold.charged } : null;
      }
      // business-plans.MCP_ASYNC.8 — ran before its reservation answered, and the charge was refused afterwards.
      if (options.uncharged) this.meter.markUncharged(options.uncharged, now);
      this.store.add(cells, now);
      return cells.length;
    });
    if (accepted < 0) return { accepted: 0, duplicate: true };
    // PRIVACY.4 — the global totals get the same counts without account or connection.
    const totals = this.env.USAGE_TOTALS;
    if (totals) {
      this.state.waitUntil(
        totalsFor(this.env, options.accountTag ?? "")
          .add(cells, (options.accountTag ?? "").slice(0, 16))
          .catch((error: unknown) => console.error("[usage] totals failed:", error instanceof Error ? error.message : error)),
      );
    }
    this.state.waitUntil(ensureDailyAlarm(this.state, now).catch(() => undefined));
    return { accepted, duplicate: false, ...(options.settle ? { settled } : {}) };
  }

  /** mcp-usage-ledger.SINGLE.2 — a cloud reservation whose call was recorded another way (the meter's settle). */
  async settleReservation(actionId: string): Promise<void> {
    this.store.settleReservation(actionId);
  }

  /** mcp-usage-ledger.SINGLE.6 — one reservation or refund, decided and written in one transaction. */
  async use(req: UseRequest, now = Date.now()): Promise<UseAnswer> {
    const answer = this.state.storage.transactionSync(() => this.store.use(req, now));
    this.state.waitUntil(ensureDailyAlarm(this.state, now).catch(() => undefined));
    return answer;
  }

  /** mcp-overage-billing.LEDGER.7 — a cycle's extra actions (read only). */
  async overageCycle(range: { from: number; to: number }): Promise<CycleOverage> {
    return this.store.overage.cycle(range);
  }

  /** mcp-overage-billing.LEDGER.8 — claim a cycle for billing (once). */
  async overageClaim(range: { from: number; to: number }, now = Date.now()): Promise<{ ok: boolean; mark: BillMark | null }> {
    return this.state.storage.transactionSync(() => this.store.overage.claim(range, now));
  }

  /** mcp-overage-billing.BILL.5-9 — the claimed cycle's outcome. */
  async overageFinish(from: number, state: "billed" | "carried" | "none" | "failed", detail: { amountMc?: number; calls?: number; invoice?: string | null }, now = Date.now()): Promise<BillMark | null> {
    return this.state.storage.transactionSync(() => this.store.overage.finish(from, state, detail, now));
  }

  /**
   * mcp-usage-ledger.PLAN.4-5, SINGLE.3, SINGLE.5 — the plan this account is judged against: the cached one while fresh,
   * the stale one while a fresh one is fetched in the background, and only with nothing cached a fetch the call waits
   * for (null when rest-api cannot answer: the call runs).
   */
  async planFor(phone: string, now = Date.now(), fetchImpl: typeof fetch = fetch): Promise<LedgerPlan | null> {
    const cached = this.store.plan();
    if (cached && planFresh(cached.fetchedAt, cached.plan.ttlSeconds, now, cached.plan.period)) return cached.plan;
    const refresh = fetchPlan(this.env, phone, fetchImpl).then((fresh) => {
      if (fresh) this.store.setPlan(fresh, Date.now());
      return fresh;
    });
    if (cached) {
      this.state.waitUntil(refresh.catch(() => undefined));
      return cached.plan;
    }
    return refresh.catch(() => null);
  }

  /**
   * mcp-usage-ledger.SINGLE.4 — before one cloud call: for an enforced account reserve it (refused past the week's
   * number); for any other account nothing is reserved. `offset` (SINGLE.14) reads the other written form's week.
   */
  async cloudBegin(
    input: { phone: string; actionId: string; tool: string; kind?: string; accountRef?: string },
    now = Date.now(),
    fetchImpl: typeof fetch = fetch,
  ): Promise<CloudBegin> {
    if (UNCOUNTED_TOOLS.has(input.tool)) return { state: "run", reserved: false, plan: null, use: null };
    const plan = await this.planFor(input.phone, now, fetchImpl);
    // mcp-overage-billing.LEDGER.1, mcp-usage-ledger.CREDITS.1 — a month plan is reserved when parsePlan says enforce
    // (postpaid overage, or a credits month rest-api holds to its number: free and lifetime).
    if (!plan?.enforce || plan.limit === null || !plan.period) {
      return { state: "run", reserved: false, plan, use: null };
    }
    const unit = plan.unit === "credits" ? "credits" : "actions";
    const offset = input.accountRef
      ? await otherFormsUsed(this.env, input.phone, input.accountRef, { kind: plan.period, unit, since: plan.since ?? null }, now).catch(() => 0)
      : 0;
    const use = await this.use(
      {
        change: "reserve", path: "cloud", actionIds: [input.actionId], limit: plan.limit, enforce: true, offset, period: plan.period,
        overage: plan.overage ?? null, unit, since: plan.since ?? null, credits: creditsOf(input.tool, input.kind ?? ""),
      },
      now,
    );
    return use.ok ? { state: "run", reserved: use.counted > 0, plan, use } : { state: "refused", reserved: false, plan, use };
  }

  /**
   * mcp-usage-ledger.MODEL.3, READ.3 — this account's week and month (the current ones unless named), the cached plan
   * and when each window passed it (SHADOW.3). Read only.
   */
  async windows(opts: { week?: string; month?: string; since?: number | null } = {}, now = Date.now()): Promise<LedgerWindows> {
    const week = opts.week ? windowRange("week", opts.week) : currentWindow("week", now);
    const monthWhole = opts.month ? windowRange("month", opts.month) : currentWindow("month", now);
    // mcp-usage-ledger.CREDITS.6 — the month from the since day, when one is asked for and falls inside it.
    const month = monthWhole ? judgedRange(monthWhole, opts.since) : null;
    const cached = this.store.plan();
    return {
      week: week ? this.store.windowCount(week) : null,
      month: month ? this.store.windowCount(month) : null,
      since: this.store.since(),
      plan: cached ? { ...cached.plan, fetchedAt: cached.fetchedAt } : null,
      crossed: {
        week: week ? this.store.crossedAt("week", week.period) : null,
        month: month ? this.store.crossedAt("month", month.period) : null,
      },
    };
  }

  /**
   * mcp-usage-ledger.SHADOW.1-2, PLAN.4-5 — after a recorded call or batch (always from waitUntil, never before a call):
   * refresh the plan when it is stale and keep when the plan's window first passed its limit. Never throws, never
   * refuses anything.
   */
  async shadowAfter(phone: string, now = Date.now(), fetchImpl: typeof fetch = fetch): Promise<ShadowWindow | null> {
    try {
      let cached = this.store.plan();
      if (!cached || !planFresh(cached.fetchedAt, cached.plan.ttlSeconds, now, cached.plan.period)) {
        const fresh = await fetchPlan(this.env, phone, fetchImpl);
        if (fresh) {
          this.store.setPlan(fresh, now);
          cached = { plan: fresh, fetchedAt: now };
        }
      }
      const plan = cached?.plan;
      if (!plan || plan.limit === null || !plan.period) return null;
      const range = judgedRange(currentWindow(plan.period, now), plan.since);
      const count = this.store.windowCount(range);
      // mcp-usage-ledger.CREDITS.5 — a credits plan is compared in credits.
      const counted = plan.unit === "credits" ? count.credits : count.counted;
      if (counted > plan.limit) this.store.markCrossed(plan.period, range.period, plan.limit, now);
      return shadowOf(plan.limit, counted, this.store.crossedAt(plan.period, range.period));
    } catch (error) {
      console.error("[ledger] shadow failed:", error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** mcp-usage-accounting.REPORT.1 — the month's rows, the account's connections and the first counted day. */
  async report(month: string): Promise<{ rows: DayRow[]; connections: ConnectionRow[]; since: string | null; uncharged: number; test: boolean }> {
    // business-plans.MCP_ASYNC.8 — the month's actions that ran and could not be charged.
    // business-plans.TEST_ACCOUNT.3 — and whether rest-api said this is a test account (charged on a test balance).
    // mcp-usage-ledger.KALLY_COUNT.3 — while Kally does not count, its rows stay out of the report (counted = the window's).
    const kally = this.store.kallyCounts();
    const rows = this.store.monthRows(month).filter((r) => kally || r.connection !== KALLY_CONNECTION);
    return { rows, connections: this.store.connections(), since: this.store.since(), uncharged: this.meter.uncharged(month), test: this.meter.isTest(month) };
  }

  /** connections-none.READ.1 — the month's rows for Connected apps, and whether the account is known to have none. */
  async connectionsView(month: string, now = Date.now()): Promise<{ rows: DayRow[]; none: boolean }> {
    return { rows: (await this.report(month)).rows, none: this.store.nothingConnected(now) };
  }

  /** connections-none.STORE.3 */
  async nothingConnected(askedAt: number): Promise<void> {
    this.store.noteNothingConnected(askedAt);
  }

  /** connections-none.CONNECT.1 */
  async connectionMade(now = Date.now()): Promise<void> {
    this.store.noteConnectionMade(now);
  }

  async hours(from: number, to: number): Promise<Record<string, unknown>[]> {
    return this.store.hours(from, to);
  }

  /**
   * mcp-group-admin.BUSINESS.1-2 — resolves Business eligibility for this account.
   * Unreachable rest-api / missing plan fails closed (false). Dev-only test override is strictly
   * gated behind env.ALLOW_TEST_PLAN_OVERRIDE === "true" (never set in production).
   */
  private async resolveGroupAdminBusiness(
    phone: string,
    planOverride: string | null | undefined,
    now: number,
    fetchImpl: typeof fetch = fetch,
  ): Promise<boolean> {
    if (this.env.ALLOW_TEST_PLAN_OVERRIDE === "true") {
      const forced = (typeof planOverride === "string" && planOverride.trim())
        ? planOverride
        : (typeof this.env.GROUP_ADMIN_TEST_PLAN_OVERRIDE === "string" && this.env.GROUP_ADMIN_TEST_PLAN_OVERRIDE.trim())
          ? this.env.GROUP_ADMIN_TEST_PLAN_OVERRIDE
          : null;
      if (forced) return isBusinessPlanTier(forced);
    }
    if (!phone) return false;
    const plan = await this.planFor(phone, now, fetchImpl).catch(() => null);
    return isBusinessPlanTier(plan);
  }

  /** mcp-group-admin.BUSINESS.1-2, LIMITS.1-6 — server-side gate before a group/community admin action. */
  async groupAdminCheck(
    input: {
      phone: string;
      tool: string;
      action: string;
      targetHash?: string;
      count?: number;
      isDryRun?: boolean;
      configOverride?: unknown;
      planOverride?: string | null;
    },
    now = Date.now(),
    fetchImpl: typeof fetch = fetch,
  ): Promise<GroupAdminCheckResult> {
    const isBusiness = await this.resolveGroupAdminBusiness(input.phone, input.planOverride, now, fetchImpl);
    return this.groupAdmin.check({
      tool: input.tool,
      action: input.action,
      targetHash: input.targetHash,
      count: input.count,
      now,
      isBusiness,
      isDryRun: input.isDryRun,
      configOverride: input.configOverride,
    });
  }

  /** mcp-group-admin.LIMITS.2 — idempotent event recording after a completed group/community admin mutation. */
  async groupAdminRecord(
    input: { eventId: string; tool: string; action: string; targetHash?: string; count?: number },
    now = Date.now(),
  ): Promise<{ recorded: boolean; duplicate: boolean }> {
    const result = this.state.storage.transactionSync(() => this.groupAdmin.record({ ...input, now }));
    this.state.waitUntil(ensureDailyAlarm(this.state, now).catch(() => undefined));
    return result;
  }

  /** mcp-group-admin.LIMITS.6 — trips the account-wide 24-hour circuit breaker after a WhatsApp rate error. */
  async groupAdminTrip(
    input: { reason?: string; durationMs?: number } = {},
    now = Date.now(),
  ): Promise<GroupAdminBreakerInfo> {
    return this.state.storage.transactionSync(() => this.groupAdmin.tripBreaker({ ...input, now }));
  }

  /** mcp-group-admin.LIMITS.1, UI.1-3 — reads current risk level, limits, breaker state, and Business eligibility. */
  async groupAdminState(
    input: { phone?: string; configOverride?: unknown; planOverride?: string | null } = {},
    now = Date.now(),
    fetchImpl: typeof fetch = fetch,
  ): Promise<GroupAdminStateSnapshot & { isBusiness: boolean }> {
    const isBusiness = await this.resolveGroupAdminBusiness(input.phone ?? "", input.planOverride, now, fetchImpl);
    return { ...this.groupAdmin.getState(now, input.configOverride), isBusiness };
  }

  /** mcp-group-admin.LIMITS.1, UI.2 — persists validated and hard-ceiling-clamped group-admin settings. */
  async groupAdminSaveSettings(
    input: { level: GroupAdminRiskLevel; custom?: unknown; acceptedRisk?: boolean; configOverride?: unknown },
    now = Date.now(),
  ): Promise<GroupAdminStateSnapshot> {
    return this.state.storage.transactionSync(() => this.groupAdmin.saveSettings({ ...input, now }));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.store.prune(now);
    this.groupAdmin.prune(now);
    this.state.storage.transactionSync(() => {
      const stale = this.meter.sweep(now);
      if (stale.length) this.store.add(stale, now);
      this.meter.prune(now);
    });
    await this.state.storage.setAlarm(now + DAY_MS);
  }
}

export class UsageTotals extends DurableObject<Env> {
  private store: TotalsStore;
  private state: DoState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.state = ctx as unknown as DoState;
    this.store = new TotalsStore(this.state.storage.sql);
  }

  async add(cells: UsageCell[], accountTag: string): Promise<void> {
    this.state.storage.transactionSync(() => this.store.add(cells, accountTag || "unknown"));
    await ensureDailyAlarm(this.state, Date.now());
  }

  async report(fromDay: string, toDay: string) {
    return this.store.report(fromDay, toDay);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.store.prune(now);
    await this.state.storage.setAlarm(now + DAY_MS);
  }
}

/** mcp-usage-ledger.SINGLE.4 — what the relay does with one cloud call. */
export interface CloudBegin {
  state: "run" | "refused";
  /** The call holds a reservation: give it back if it fails (`use` refund), settle it with its record. */
  reserved: boolean;
  plan: LedgerPlan | null;
  /** The week after the reservation (or the refusal), when one was asked for. */
  use: UseAnswer | null;
}

export interface LedgerWindows {
  week: WindowCount | null;
  month: WindowCount | null;
  since: string | null;
  plan: (LedgerPlan & { fetchedAt: number }) | null;
  crossed: { week: number | null; month: number | null };
}

/** mcp-usage-ledger.TOTALS.1 — how many global totals objects calls are spread over (1 = the old single "global"). */
export const DEFAULT_TOTALS_SHARDS = 16;

export function totalsShards(env: Pick<Env, "USAGE_TOTALS_SHARDS">): number {
  const n = Number(env.USAGE_TOTALS_SHARDS ?? DEFAULT_TOTALS_SHARDS);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : DEFAULT_TOTALS_SHARDS;
}

/** mcp-usage-ledger.TOTALS.1, TOTALS.3 — an account always lands in the same shard (FNV-1a of its tag). */
export function totalsShardName(accountTag: string, shards: number): string {
  if (shards <= 1) return "global";
  let h = 0x811c9dc5;
  for (let i = 0; i < accountTag.length; i++) {
    h ^= accountTag.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `global:${h % shards}`;
}

/** Every totals object /admin/usage reads: the old "global" (days before the split) and every shard (TOTALS.2). */
export function totalsNames(env: Pick<Env, "USAGE_TOTALS_SHARDS">): string[] {
  const shards = totalsShards(env);
  return shards <= 1 ? ["global"] : ["global", ...Array.from({ length: shards }, (_, i) => `global:${i}`)];
}

function totalsFor(env: Env, accountTag: string) {
  const ns = env.USAGE_TOTALS!;
  return ns.get(ns.idFromName(totalsShardName(accountTag.slice(0, 16), totalsShards(env))));
}

/** mcp-usage-ledger.SINGLE.14 — this week's counted actions in the ledgers of the phone's other written form. */
export async function otherFormsWeek(env: Pick<Env, "USAGE_LEDGER" | "PHONE_REF_SECRET">, phone: string, ownRef: string, now = Date.now()): Promise<number> {
  return otherFormsUsed(env, phone, ownRef, { kind: "week", unit: "actions", since: null }, now);
}

/**
 * mcp-usage-ledger.SINGLE.14, CREDITS.7 — what the phone's other written form used of the same window (the week, or the
 * month from its since day), in the plan's unit.
 */
export async function otherFormsUsed(
  env: Pick<Env, "USAGE_LEDGER" | "PHONE_REF_SECRET">,
  phone: string,
  ownRef: string,
  w: { kind: WindowKind; unit: "credits" | "actions"; since: number | null },
  now = Date.now(),
): Promise<number> {
  const refs = await accountRefsForPhone(phone, env.PHONE_REF_SECRET);
  const others = refs.filter((ref) => ref !== ownRef);
  if (!others.length) return 0;
  const opts = w.kind === "week" ? { week: currentWindow("week", now).period } : { month: currentWindow("month", now).period, since: w.since };
  const parts = await Promise.all(others.map((ref) => ledgerFor(env, ref).windows(opts, now) as Promise<LedgerWindows>));
  return parts.reduce((n, p) => {
    const win = w.kind === "week" ? p.week : p.month;
    return n + (w.unit === "credits" ? win?.credits ?? 0 : win?.counted ?? 0);
  }, 0);
}

/** The ledger of an account. */
export function ledgerFor(env: Pick<Env, "USAGE_LEDGER">, accountRef: string) {
  if (!env.USAGE_LEDGER) throw new Error("Usage ledger not bound");
  return env.USAGE_LEDGER.get(env.USAGE_LEDGER.idFromName(`usage:${accountRef}`));
}
