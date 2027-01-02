/**
 * refresh-failures (features/mcp-relay/refresh-failures.feature.yaml) — one log line for each refused token refresh, so
 * "the app keeps asking to reconnect" can be explained. The line holds fixed words only: never a token, a phone number,
 * an account or connection id, a client id, or text taken from the request or the answer.
 */
import { normalizeCloudApp } from "./usage";

export type RefreshFailureReason =
  | "idle-expired"
  | "app-switched-off"
  | "missing-token"
  | "malformed-token"
  | "connection-gone"
  | "connection-replaced"
  | "stale-token"
  | "other-client"
  | "expired"
  | "unknown-client"
  | "client-auth-failed"
  | "exception"
  | "other";

/** REASON.1 — the OAuth library's own fixed descriptions. */
const BY_DESCRIPTION: Record<string, RefreshFailureReason> = {
  "Refresh token is required": "missing-token",
  "Invalid token format": "malformed-token",
  "Grant not found": "connection-gone",
  "Invalid refresh token": "stale-token",
  "Client ID mismatch": "other-client",
  "Refresh token has expired": "expired",
  "Client not found": "unknown-client",
  "Client ID is required": "unknown-client",
};

export function reasonFromDescription(description: unknown): RefreshFailureReason {
  if (typeof description !== "string") return "other";
  if (Object.hasOwn(BY_DESCRIPTION, description)) return BY_DESCRIPTION[description];
  return description.startsWith("Client authentication failed") ? "client-auth-failed" : "other";
}

async function appOf(kv: KVNamespace, clientId: string): Promise<string | null> {
  if (!clientId) return null;
  const client = await kv.get<{ clientName?: string }>(`client:${clientId}`, "json");
  return client ? normalizeCloudApp(client.clientName) : null;
}

/** REASON.2 — the account has another connection from the same app: a later sign-in took this one's place. */
async function hasOtherConnection(kv: KVNamespace, userId: string, clientId: string): Promise<boolean> {
  const { keys } = await kv.list({ prefix: `grant:${userId}:`, limit: 20 });
  const grants = await Promise.all(keys.map((key) => kv.get<{ clientId?: string }>(key.name, "json")));
  return grants.some((grant) => grant?.clientId === clientId);
}

export interface RefreshFailure {
  status: number;
  reason?: RefreshFailureReason;
  /** The refusal, read for its description when no reason is given. */
  response?: Response;
  clientId?: string | null;
  userId?: string | null;
}

/** LOG.1-3 — writes the line. Never throws: a log must not change the answer. */
export async function logRefreshFailure(kv: KVNamespace, failure: RefreshFailure): Promise<void> {
  let reason: RefreshFailureReason = failure.reason ?? "other";
  let app = "unknown";
  try {
    if (!failure.reason && failure.response) {
      const body = (await failure.response.json().catch(() => null)) as { error_description?: unknown } | null;
      reason = reasonFromDescription(body?.error_description);
    }
    const clientId = failure.clientId ?? "";
    const known = await appOf(kv, clientId);
    if (known) app = known;
    // Only for a registered app, so a made-up request cannot cause the extra reads.
    if (reason === "connection-gone" && known && failure.userId && (await hasOtherConnection(kv, failure.userId, clientId))) {
      reason = "connection-replaced";
    }
  } catch {
    // Whatever is known so far is still worth a line.
  }
  console.warn("[refresh-failed]", JSON.stringify({ reason, app, status: failure.status }));
}
