import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { RelayRoom } from "./relay-room";
import type { DeploymentChainDO } from "./deployment-chain";
import type { UsageLedger, UsageTotals } from "./usage-ledger";

export interface Env {
  MCP_OBJECT: DurableObjectNamespace;
  /** claude-directory.SESSION.1 — sessions of /mcp/claude-directory. */
  CLAUDE_DIRECTORY_MCP?: DurableObjectNamespace;
  RELAY_ROOM: DurableObjectNamespace<RelayRoom>;
  DEPLOYMENT_CHAIN: DurableObjectNamespace<DeploymentChainDO>;
  /** mcp-usage-accounting.STORE.1 — one ledger per account. */
  USAGE_LEDGER?: DurableObjectNamespace<UsageLedger>;
  /** mcp-usage-accounting.ADMIN.1 — global totals without accounts. */
  USAGE_TOTALS?: DurableObjectNamespace<UsageTotals>;
  /** mcp-usage-accounting.STORE.4 — "off" stops recording (kill switch); anything else records. */
  USAGE_LEDGER_ENABLED?: string;
  /**
   * business-plans.MCP_LEDGER.1 — "on" lets the ledger meter Claude and ChatGPT overage (rest-api still has to answer
   * metered for the account); anything else: nothing is reserved, charged or marked, as before.
   */
  MCP_OVERAGE_LEDGER?: string;
  /**
   * disabled-gating.SWITCH.4 — phones whose tool calls are checked against rest-api's disabled-account answer
   * ("*" = every account; unset or empty = nobody, every call runs as before). rest-api's own switch still decides.
   */
  DISABLED_FULL_GATING_PHONES?: string;
  /**
   * Not read since mcp-usage-ledger.SINGLE.15 (Kaption-AI monorepo): every account is counted in its ledger and rest-api's
   * plan answer says who is held to a weekly number. Kept for a rollback to the previous relay.
   */
  WEEKLY_PLAN_LIMITS_PHONES?: string;
  /**
   * mcp-usage-pricing.USAGE.5-8 — "on"/"*" or a phone list: tool results carry what is left (_meta.kaption.usage, the
   * X-Kaption-Usage-* headers, a short line near the limit). Unset or "off": responses are byte-for-byte unchanged.
   */
  MCP_USAGE_IN_RESULTS?: string;
  /**
   * mcp-usage-ledger.SHADOW.1 (Kaption-AI monorepo) — phones whose ledger keeps its plan and judges its windows against
   * it, without enforcing anything ("*" = everyone; unset, empty or "off" = nobody: nothing is fetched or stored).
   */
  LEDGER_SHADOW?: string;
  /**
   * mcp-apps-cards.FLAG.1 (Kaption-AI monorepo) — "flags": ask the flags worker whether MCP_APPS_CARDS is on for the
   * account; unset, empty or "off": no cards and no request (kill switch).
   */
  MCP_APPS_CARDS?: string;
  /**
   * mcp-bridge-resume.FLAG.2 (Kaption-AI monorepo) — "flags": ask the flags worker whether MCP_BRIDGE_RESUME is on for
   * the phone a bridge signs in with (calls held across a bridge reconnect); unset, empty or "off": never (kill switch).
   */
  MCP_BRIDGE_RESUME?: string;
  /**
   * mcp-bridge-resume.RELAY_FALLBACK.3 (Kaption-AI monorepo) — "on": with several bridges signed in for one account, a
   * bridge silent for 75 s is passed over and a call stuck on it moves to a live one; unset, empty or "off": the newest
   * signed-in bridge serves, as before (kill switch).
   */
  MCP_BRIDGE_FALLBACK?: string;
  /** mcp.CLOUD_RELAY.21 — "on": a read answered "still loading" is asked once of the account's next device. Default off. */
  MCP_LOADING_FALLBACK?: string;
  /**
   * mcp-connect-flow.FLAG.3 — "on": every sign-in page shows the v2 screens (remembered code: Connect only; otherwise
   * one Kaption code field with Continue and a small "Use my number instead"). Unset or "off": only browsers that came
   * through Kaption's MCP_CONNECT_FLOW_V2 (the kaption_connect_v2 cookie) see them; everyone else sees today's page.
   */
  MCP_CONNECT_SIGNIN_V2?: string;
  /**
   * mcp-connect-flow.SETUP_FLAG.3 — the sign-in page for a /mcp?setup=<ID> address: "on" for every setup ID; unset or
   * "off" (default) only for IDs made with ?preview=1 (testing on the live relay); "kill" for none. Making IDs and the
   * lookup / claim APIs answer either way (nothing reaches them unless the website or the app use them).
   */
  MCP_SETUP_ID?: string;
  /** mcp-chatgpt-plugin.RELAY.1 — "on": a ChatGPT link that asks for Kaption's plugin (Kaption's flag makes them) goes there. */
  MCP_CHATGPT_PLUGIN?: string;
  /** mcp-chatgpt-plugin.RELAY.4 — "on": ChatGPT links without plugin=1 (Kaption before 0.99.80) go to the plugin too. */
  MCP_CHATGPT_PLUGIN_DEFAULT?: string;
  /**
   * mcp-chatgpt-plugin.COLD.3 — the setup sign-in for Connect pressed in ChatGPT with no Kaption code in the browser — "on" for
   * everyone; unset or "off" only for a browser that opened /setup/chatgpt?preview=1; "kill" for nobody.
   */
  MCP_CHATGPT_SETUP?: string;
  /** mcp.RELAY_FILES.3 (Kaption-AI monorepo) — the private R2 bucket holding large files behind download links. */
  FILES?: R2Bucket;
  /** mcp.RELAY_FILES — uploads, links and their totals (MediaFiles Durable Object). */
  MEDIA_FILES?: DurableObjectNamespace;
  /** api-mode.STORE.1 — API apps, tokens, replay caches, rate windows and audit log (ApiKeys Durable Object, one per account). */
  API_KEYS?: DurableObjectNamespace;
  /** api-mode.FLAG.1 — phones API mode is on for ("*" = everyone; unset or empty = nobody). */
  API_MODE_PHONES?: string;
  /** api-mode.SCOPES.9 — phones whose API apps may also send and manage ("*" = everyone; unset or empty = nobody: read only). */
  API_MODE_WRITE_PHONES?: string;
  /** api-mode.DPOP.5 — "on" makes DPoP proofs carry a server nonce (DPoP-Nonce, RFC 9449 §8); off by default. */
  API_DPOP_NONCE?: string;
  /** otp-guard.STORE.1 — sign-in codes, wrong-guess counts, locks and send counts (OtpGuard Durable Object). */
  OTP_GUARD?: DurableObjectNamespace;
  /** mcp.RELAY_FILES.1 — "off" stops offering download links (kill switch); anything else offers them while FILES is bound. */
  MEDIA_LINKS?: string;
  /** chatgpt-files.SWITCH.1 — "off": ChatGPT sessions list no `file` field and get base64 again (kill switch). */
  CHATGPT_FILES?: string;
  /** mcp.RELAY_FILES.5 — a shorter link life in seconds (5..3599; local tests only). Unset: 1 hour. */
  MEDIA_LINK_TTL_S?: string;
  /** mcp.RELAY_FILES.4 — the origin of upload and download URLs (default https://mcp.kaptionai.com). */
  MEDIA_LINKS_ORIGIN?: string;
  /** mcp.RELAY_FILES.1 — where the extension uploads (default https://mcp-ext.kaptionai.com). */
  MEDIA_UPLOAD_ORIGIN?: string;
  /** The flags worker (default https://flags.kaptionai.com). */
  FLAGS_URL?: string;
  /** mcp-query-incremental.LIST.4 — "off" never asks the flags worker for MCP_QUERY_INCREMENTAL (kill switch). */
  MCP_QUERY_INCREMENTAL?: string;
  /** mcp-usage-ledger.TOTALS.1 — global totals objects (default 16; "1" = the old single "global"). */
  USAGE_TOTALS_SHARDS?: string;
  /** Dev/local-test only (NEVER set in prod): allows overriding the account's plan tier for group-admin simulation. */
  ALLOW_TEST_PLAN_OVERRIDE?: string;
  /** Dev/local-test only (honored only when ALLOW_TEST_PLAN_OVERRIDE === "true"): forced plan tier for group-admin checks. */
  GROUP_ADMIN_TEST_PLAN_OVERRIDE?: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  INTERNAL_API_BASE_URL: string;
  INTERNAL_API_KEY: string;
  DEPLOY_API_KEY?: string;
  JWT_SECRET: string;
  PHONE_REF_SECRET: string;
  EPHEMERAL_STATE_SECRET: string;
  BUILD_HASH: string;
  COMMIT_SHA: string;
  /**
   * mcp-connect-flow.SETUP_KPI.4 — GA4 Measurement Protocol API secret for the website's property (G-48T4DRM70E), set with
   * `wrangler secret put GA4_MP_API_SECRET`. Unset: the setup funnel is only logged, nothing is sent to GA4.
   */
  GA4_MP_API_SECRET?: string;
  OPENAI_APPS_CHALLENGE_TOKEN?: string;
  OPENAI_REVIEW_PASSWORD_SHA256?: string;
  OPENAI_REVIEW_PHONE?: string;
}

export interface RateLimitRecord {
  count: number;
  windowStart: number;
}

export interface ExtensionSession {
  accountRef: string;
  phoneCiphertext: string;
  createdAt: number;
}

export interface DeploymentEvent {
  version: string;
  commitSha: string;
  buildHash: string;
  sigstoreBundleUrl: string;
  rekorLogIndex: string;
  deployedAt: string;
  // Phase 2: post-deploy attestation fields (optional for backwards compat)
  cfVersionId?: string;
  preDeployRekorIndex?: string;
  source?: "github-actions" | "manual" | "heartbeat";
}

export interface ChainEntry {
  sequence: number;
  chainHash: string;
  event: DeploymentEvent;
  previousHash: string;
}
