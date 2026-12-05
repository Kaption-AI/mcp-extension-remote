/**
 * disabled-gating.MCP.1-5, SWITCH.4 (Kaption-AI monorepo: features/rest-api/disabled-gating.feature.yaml) — a blocked
 * (DISABLED) Kaption account gets no Claude or ChatGPT actions through the cloud relay.
 *
 * Only accounts whose phone is in DISABLED_FULL_GATING_PHONES ("*" = everyone; unset or empty = nobody) are asked
 * about; for every other account nothing is asked and every call runs exactly as before. A listed account is asked
 * once per ttl_seconds at rest-api's POST /__internal/mcp-ledger/access {phone} (the key the relay already holds),
 * which decides from the DB row and the effective plan (grants, packs and Lifetime count) and applies rest-api's own
 * switch. When rest-api cannot answer the call runs (MCP.5) and the next call asks again.
 *
 * The plans, checkout and help tools keep answering (MCP.2) so the assistant can tell the user how to come back.
 */
import type { Env } from "./types";
import { safeNoticeUrl, type NoticeReason } from "./billing-notice";

/** disabled-gating.MCP.2 */
export const DISABLED_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "kaption_plans",
  "create_kaption_checkout_link",
  "kaption_help",
  "report_bug",
  "get_api_info",
]);
export const DISABLED_PLANS_URL = "https://kaptionai.com/pricing";
/** disabled-gating.MCP.1 — used when rest-api's answer carries no message of its own (shown to the user, SHAPE.3). */
export const DISABLED_FALLBACK_TEXT = `Your Kaption plan is not active, so Claude and ChatGPT can't use Kaption right now. Choose a plan here: ${DISABLED_PLANS_URL} — it works again about 2 minutes after paying.`;
/** Recorded in the usage ledger as a refused call (usage.ts outcomeOf). */
export const DISABLED_CODE = "refused";
const DEFAULT_TTL_S = 600;

type GateEnv = Pick<Env, "INTERNAL_API_BASE_URL" | "INTERNAL_API_KEY" | "DISABLED_FULL_GATING_PHONES">;

const digitsOf = (value: unknown) => String(value ?? "").replace(/\D/g, "");

/** disabled-gating.SWITCH.4 — is this phone in the relay's rollout list. */
export function gatedPhone(phone: unknown, env: Pick<Env, "DISABLED_FULL_GATING_PHONES">): boolean {
  const digits = digitsOf(phone);
  if (!digits) return false;
  const list = String(env.DISABLED_FULL_GATING_PHONES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes("*") || list.some((entry) => digitsOf(entry) === digits);
}

/** Any phone listed at all (so a session with the list unset never even looks its phone up). */
export function gatingConfigured(env: Pick<Env, "DISABLED_FULL_GATING_PHONES">): boolean {
  return String(env.DISABLED_FULL_GATING_PHONES ?? "").split(",").some((s) => s.trim());
}

export interface AccessAnswer {
  blocked: boolean;
  message: string | null;
  ttlSeconds: number;
  /**
   * lifetime-local.HOLDER.7 (Kaption-AI monorepo) — rest-api counts this account's Claude/ChatGPT calls by the week
   * (`weekly: true`, or a weekly-limit-reached refusal): every Lifetime account, and free/lifetime inside
   * WEEKLY_PLAN_LIMITS. The relay then counts each cloud call on the weekly ledger (weekly-usage.ts beginUse).
   */
  weekly: boolean;
  /** mcp-billing-notice.REASON.5 — why the account is blocked (payment, free_over, other), when rest-api says. */
  reason?: NoticeReason | null;
  /** mcp-billing-notice.REASON.2-3 — the payment or subscribe link inside the message, when rest-api gives one. */
  url?: string | null;
}

/** disabled-gating.MCP.3 — rest-api's answer, or null when it cannot answer (MCP.5). */
export async function fetchAccess(env: GateEnv, phone: string, fetchImpl: typeof fetch = fetch): Promise<AccessAnswer | null> {
  if (!env.INTERNAL_API_BASE_URL || !env.INTERNAL_API_KEY) return null;
  try {
    const res = await fetchImpl(`${env.INTERNAL_API_BASE_URL.replace(/\/$/, "")}/__internal/mcp-ledger/access`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": env.INTERNAL_API_KEY },
      body: JSON.stringify({ phone }),
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status !== 200) {
      // mcp-usage-ledger.NO_ACCESS.2 — a failed answer lets the call run (disabled-gating.MCP.5); say why (no phone).
      console.warn(`[disabled-gate] access answered ${res.status}`);
      return null;
    }
    const d = (await res.json().catch(() => null)) as { blocked?: unknown; message?: unknown; ttl_seconds?: unknown; weekly?: unknown; code?: unknown; reason?: unknown; url?: unknown; plans_url?: unknown } | null;
    if (!d || typeof d.blocked !== "boolean") return null;
    const ttl = typeof d.ttl_seconds === "number" && Number.isInteger(d.ttl_seconds) && d.ttl_seconds >= 30 && d.ttl_seconds <= 86_400 ? d.ttl_seconds : DEFAULT_TTL_S;
    const weekly = d.weekly === true || d.code === "weekly-limit-reached";
    const reason = d.reason === "payment" || d.reason === "free_over" || d.reason === "other" ? d.reason : null;
    const url = safeNoticeUrl(d.url) ?? (reason === "other" ? null : safeNoticeUrl(d.plans_url));
    return { blocked: d.blocked, message: typeof d.message === "string" && d.message ? d.message.slice(0, 2000) : null, ttlSeconds: ttl, weekly, reason, url };
  } catch (error) {
    console.warn("[disabled-gate] access failed:", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** One session's view of whether its account is blocked (kept for the answer's ttl). */
export class DisabledGate {
  private view: { answer: AccessAnswer; until: number } | null = null;
  /** mcp-usage-ledger.NO_ACCESS.9 — the account's phone as last looked up (for the refusal KPI). */
  phone: string | null = null;

  constructor(
    private readonly deps: {
      env: GateEnv;
      /** The account's phone (the relay room's metering phone), or null when unknown. */
      phone: () => Promise<string | null>;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {}

  /** disabled-gating.MCP.1-2, MCP.5 — the refusal text for this tool call, or null to let it run. */
  async refusal(tool: string): Promise<string | null> {
    if (DISABLED_ALLOWED_TOOLS.has(tool)) return null;
    return this.blocked();
  }

  /**
   * mcp-usage-ledger.NO_ACCESS.7 (Kaption-AI monorepo) — the refusal text when the account is blocked, whatever the
   * tool (so kaption_help can answer it without an error), or null.
   */
  async blocked(): Promise<string | null> {
    if (!gatingConfigured(this.deps.env)) return null;
    const now = (this.deps.now ?? Date.now)();
    if (this.view && this.view.until > now) return this.text(this.view.answer);
    let phone: string | null = null;
    try {
      phone = await this.deps.phone();
    } catch {
      phone = null;
    }
    this.phone = phone;
    if (!phone) {
      console.warn("[disabled-gate] no metering phone for this session: not checked");
      return null;
    }
    if (!gatedPhone(phone, this.deps.env)) {
      // Outside the rollout: nothing is asked; the room is not looked up again for a while.
      this.view = { answer: { blocked: false, message: null, ttlSeconds: DEFAULT_TTL_S, weekly: false }, until: now + DEFAULT_TTL_S * 1000 };
      return null;
    }
    const answer = await fetchAccess(this.deps.env, phone, this.deps.fetch ?? fetch);
    if (!answer) return null;
    this.view = { answer, until: now + answer.ttlSeconds * 1000 };
    return this.text(answer);
  }

  /**
   * lifetime-local.HOLDER.7 — whether rest-api's last answer (still within its ttl) said this account is counted by the
   * week. False before any answer, after the ttl, or outside the rollout.
   */
  weekly(): boolean {
    const now = (this.deps.now ?? Date.now)();
    return !!this.view && this.view.until > now && this.view.answer.weekly;
  }

  /**
   * mcp-billing-notice.SHAPE.4 — the reason and link of the last blocked answer (still within its ttl), for the result's
   * structuredContent; null when not blocked.
   */
  notice(): { reason: NoticeReason; url: string | null } | null {
    const now = (this.deps.now ?? Date.now)();
    if (!this.view || this.view.until <= now || !this.view.answer.blocked) return null;
    const a = this.view.answer;
    return { reason: a.reason ?? (a.message ? "other" : "free_over"), url: a.url ?? (a.message ? null : DISABLED_PLANS_URL) };
  }

  private text(answer: AccessAnswer): string | null {
    return answer.blocked ? answer.message ?? DISABLED_FALLBACK_TEXT : null;
  }
}

/** mcp-usage-ledger.NO_ACCESS.9 — the KPI event of one refusal of a blocked account. */
export const REFUSED_DISABLED_EVENT = "mcp-relay-refused-disabled";
/** mcp-usage-ledger.NO_ACCESS.9 — at most this many KPI events a session an hour. */
export const REFUSED_KPI_PER_HOUR = 60;

/**
 * mcp-usage-ledger.NO_ACCESS.9 — reports refusals of a blocked account to rest-api's KPI intake (the same table the
 * extension's MCP events land in), capped per session; never throws, never delays the answer.
 */
export class RefusedKpi {
  private hour = 0;
  private sent = 0;

  constructor(private readonly deps: { env: Pick<Env, "INTERNAL_API_BASE_URL">; fetch?: typeof fetch; now?: () => number }) {}

  send(input: { phone: string | null; tool: string; client?: string | null; road: "cloud" | "api" }): Promise<void> {
    const digits = digitsOf(input.phone);
    if (!digits || !this.deps.env.INTERNAL_API_BASE_URL) return Promise.resolve();
    const hour = Math.floor((this.deps.now ?? Date.now)() / 3_600_000);
    if (hour !== this.hour) {
      this.hour = hour;
      this.sent = 0;
    }
    if (this.sent >= REFUSED_KPI_PER_HOUR) return Promise.resolve();
    this.sent += 1;
    const body = {
      event: REFUSED_DISABLED_EVENT,
      user: digits,
      userPlan: "DISABLED",
      errorCode: "plan-limit",
      errorMessage: "account disabled: plan inactive",
      feedbackComment: JSON.stringify({ tool: input.tool, mcpClient: input.client ?? "unknown", road: input.road }),
      appVersion: "relay",
      host: "relay",
    };
    return (this.deps.fetch ?? fetch)(`${this.deps.env.INTERNAL_API_BASE_URL.replace(/\/$/, "")}/api/v4/report-kpi`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "kaption-mcp-relay" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    }).then(() => undefined, () => undefined);
  }
}
