/**
 * mcp-connect-source.RELAY.1-3 (Kaption's features/mcp/mcp-connect-source.feature.yaml) — where a connection was
 * started, recorded on the grant when the sign-in completes and shown in the connections list, so connections can be
 * split by source (website vs the Kaption app vs another app) without guessing.
 *
 *   website     a setup-ID address (kaptionai.com's "Add Kaption to Claude", /setup/claude, POST /setup)
 *   chatgpt_plugin  Connect pressed in ChatGPT without a Kaption code in that browser (mcp-chatgpt-plugin.COLD.8)
 *   kaption_app a Kaption connect code (Add an assistant in the extension or the desktop app; their own KPI rows say which)
 *   other_app   the phone-code sign-in with no Kaption code (an address pasted into any app)
 *   review      the store reviewers' sign-in
 *   unknown     connections made before this was recorded
 */
export type ConnectionSource = "website" | "chatgpt_plugin" | "kaption_app" | "other_app" | "review" | "unknown";

const SOURCES: ReadonlySet<string> = new Set(["website", "chatgpt_plugin", "kaption_app", "other_app", "review"]);

/** RELAY.2 — the source a grant's metadata records; setup-ID grants made before RELAY.1 count as website. */
export function connectionSourceFrom(metadata: unknown): ConnectionSource {
  const m = (metadata ?? {}) as { source?: unknown; setup?: unknown };
  if (typeof m.source === "string" && SOURCES.has(m.source)) return m.source as ConnectionSource;
  if (m.setup === true) return "website";
  return "unknown";
}

/** RELAY.3 — one log line per new connection (wrangler tail / Workers Logs); no phone, account or client id. */
export function logConnectionSource(source: ConnectionSource): void {
  console.log(`[connection] created source=${source}`);
}
