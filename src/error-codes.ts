/**
 * api-mode.DOCS.6 — every `code` the relay can put in an RFC 9457 problem document (and the OAuth `error` values of the
 * API token endpoint), with what it means and what to do. The developer page (/docs/api) renders one anchor per code,
 * `#errors-<code>`, which is where each problem's `type` URL points (src/problem.ts). error-codes.test.ts fails when a
 * code used in the source has no entry here.
 *
 * Pure module: the page, the worker and the tests import it.
 */

export interface ErrorCodeDoc {
  code: string;
  status: string;
  meaning: string;
  fix?: string;
}

export interface ErrorGroup {
  id: string;
  title: string;
  intro?: string;
  codes: ErrorCodeDoc[];
}

export const ERROR_GROUPS: ErrorGroup[] = [
  {
    id: "api-calls",
    title: "API app tool calls (/api/v1/tools)",
    codes: [
      { code: "https_required", status: "400", meaning: "The request was sent over plain HTTP.", fix: "Use https://mcp.kaptionai.com." },
      { code: "credential_in_url", status: "400", meaning: "A token, secret or proof was put in the URL. Nothing in it was used.", fix: "Send the token in the Authorization header and the proof in the DPoP header. Treat the leaked credential as exposed." },
      { code: "invalid_json", status: "400", meaning: "The body is not the JSON the endpoint expects (tool arguments must be a JSON object).", fix: "Send a JSON object, e.g. {}." },
      { code: "invalid_token", status: "401", meaning: "The access token is missing, invalid, expired or belongs to a revoked app.", fix: "Mint a new token. Never retry with the old one." },
      { code: "invalid_dpop_proof", status: "400 / 401", meaning: "The DPoP proof is missing, malformed, replayed, signed by another key, or does not match the method, URL or token.", fix: "Make a fresh proof for every request with the same in-memory key the token is bound to." },
      { code: "use_dpop_nonce", status: "400 / 401", meaning: "The server wants a nonce in the DPoP proof.", fix: "Read the DPoP-Nonce response header, put it in the proof's nonce claim and retry." },
      { code: "api_access_off", status: "403", meaning: "\"Let my apps use Kaption\" is off for this account. Every app is paused.", fix: "The account owner turns it on in Kaption, AI Connectors, API." },
      { code: "api_mode_off", status: "403", meaning: "API mode is not available for this account yet.", fix: "API access is opening gradually; there is nothing the app can do." },
      { code: "ip_not_allowed", status: "403", meaning: "The call came from an address outside the app's IP binding.", fix: "Call from an allowed address, or approve a new app with the right addresses." },
      { code: "insufficient_scope", status: "403", meaning: "The token's scopes do not cover this tool, or the app is limited to a tool list that does not include it.", fix: "Use a tool the app may call (GET /api/v1/tools lists them)." },
      { code: "scope_not_available", status: "403", meaning: "Send and manage scopes are not open yet; API apps can only read for now.", fix: "Ask for read only." },
      { code: "account_disabled", status: "403", meaning: "The Kaption account is disabled.", fix: "Contact Kaption support." },
      { code: "unknown_tool", status: "404", meaning: "This account's MCP does not serve that tool.", fix: "GET /api/v1/tools lists what the app may call." },
      { code: "body_too_large", status: "413", meaning: "The arguments are larger than 64 KB." },
      { code: "rate_limited", status: "429", meaning: "Too many requests: 60 calls a minute or 1,000 an hour per app, 30 tokens a minute per app, or a per-address limit on other endpoints.", fix: "Wait for Retry-After seconds." },
      { code: "credits_exhausted", status: "429", meaning: "The account's Kaption MCP credits for this period are used up.", fix: "The account owner buys more credits or waits for the next period." },
      { code: "plan_limit", status: "429", meaning: "The account's plan does not allow this call right now.", fix: "The account owner upgrades, or waits for the allowance to reset." },
      { code: "tool_error", status: "502", meaning: "The tool ran but answered an error. The detail says what went wrong." },
      { code: "whatsapp_offline", status: "503", meaning: "Kaption is not connected: WhatsApp with Kaption (extension or desktop app) is not open on this account.", fix: "Open WhatsApp with Kaption and retry." },
      { code: "metering_unavailable", status: "503", meaning: "API calls are paused while usage metering is being set up.", fix: "Retry later." },
      { code: "timeout", status: "504", meaning: "The call took too long in WhatsApp.", fix: "Retry, or ask for less data." },
    ],
  },
  {
    id: "api-token",
    title: "API token endpoint (/api/v1/oauth/token)",
    intro: "These come back as OAuth JSON, {\"error\": \"…\", \"error_description\": \"…\"} (RFC 6749 §5.2). The token endpoint also uses invalid_dpop_proof, use_dpop_nonce, credential_in_url, api_access_off, api_mode_off, ip_not_allowed and rate_limited from the list above.",
    codes: [
      { code: "invalid_request", status: "400", meaning: "The form is malformed or a required field is missing." },
      { code: "unsupported_grant_type", status: "400", meaning: "Only grant_type=client_credentials is accepted." },
      { code: "invalid_scope", status: "400", meaning: "The scope asked for is wider than the app's.", fix: "Ask for the app's scopes or fewer." },
      { code: "unauthorized_client", status: "400", meaning: "This app may not get a token here (for example, it was approved for this computer's hub only)." },
      { code: "invalid_client", status: "401", meaning: "Authentication failed: unknown app, wrong key or secret, replayed or expired assertion, or an expired or revoked app. It never says which.", fix: "Check the client id and key file; if the app was revoked or expired, approve a new one." },
    ],
  },
  {
    id: "api-apps",
    title: "Approving apps (/api/v1/app-requests, create_api_app_link and Kaption's screens)",
    codes: [
      { code: "private_key", status: "400", meaning: "The key sent is a private key. Kaption only ever takes the public key.", fix: "Send only the public JWK (no \"d\" member). Treat that private key as exposed and make a new pair." },
      { code: "unsupported_key", status: "400", meaning: "The public key is not an ES256 (EC P-256) or Ed25519 JWK." },
      { code: "invalid_client_id", status: "400", meaning: "The client id is not in the kapp_… form." },
      { code: "not_found", status: "404", meaning: "The request, app or page does not exist (or no longer exists)." },
      { code: "request_busy", status: "409", meaning: "This approval request is being approved on another screen." },
      { code: "request_decided", status: "409", meaning: "This approval request was already approved or declined." },
      { code: "request_expired", status: "410", meaning: "The approval link expired (links last 15 minutes).", fix: "Ask for a new link." },
    ],
  },
  {
    id: "mcp-auth",
    title: "MCP connections and sign-in",
    codes: [
      { code: "authentication_required", status: "401", meaning: "No access token was sent to the MCP endpoint.", fix: "Authorize with OAuth using the resource_metadata URL in the answer." },
      { code: "missing_bearer_token", status: "401", meaning: "The extension's relay connection was opened without a token." },
      { code: "missing_credentials", status: "400", meaning: "The extension's relay connection was opened without a phone, token, JWT or wstoken." },
      { code: "unauthorized", status: "401", meaning: "The request is not signed in, or the credentials are wrong." },
      { code: "invalid_redirect_uri", status: "400", meaning: "The OAuth redirect URI is not accepted. Kaption connects to known AI apps and to apps on your own computer (localhost)." },
      { code: "invalid_authorization_request", status: "400", meaning: "The OAuth authorization request is malformed." },
      { code: "invalid_oauth_state", status: "400", meaning: "The sign-in page's OAuth state is missing or invalid.", fix: "Start connecting again from the AI app." },
      { code: "invalid_content_type", status: "400", meaning: "The sign-in form was not sent as JSON." },
      { code: "invalid_input", status: "400", meaning: "A field in the sign-in form is missing or invalid." },
      { code: "invalid_phone", status: "400", meaning: "The phone number is not in a valid format." },
      { code: "invalid_session", status: "400", meaning: "The sign-in session is missing or invalid.", fix: "Start again." },
      { code: "invalid_credentials", status: "401", meaning: "The reviewer credentials are wrong." },
      { code: "reviewer_not_configured", status: "404", meaning: "Reviewer access is not set up on this server." },
      { code: "otp_send_failed", status: "500", meaning: "The sign-in code could not be sent.", fix: "Try again." },
      { code: "otp_invalid", status: "400", meaning: "The sign-in code is wrong. The answer says how many tries are left." },
      { code: "otp_expired", status: "400", meaning: "The sign-in code expired or was not found.", fix: "Ask for a new code." },
      { code: "otp_attempts_exceeded", status: "400", meaning: "Too many wrong codes for this sign-in.", fix: "Ask for a new code." },
      { code: "otp_locked", status: "429", meaning: "Too many wrong codes for this number; sign-in is locked for a while.", fix: "Wait for Retry-After seconds." },
      { code: "verification_expired", status: "400", meaning: "The verification step expired.", fix: "Start again." },
      { code: "verification_failed", status: "500", meaning: "Signing in failed on Kaption's side.", fix: "Try again." },
      { code: "authorization_failed", status: "500", meaning: "Completing the authorization failed on Kaption's side.", fix: "Try again." },
      { code: "connect_code_expired", status: "400", meaning: "The connection code expired.", fix: "Get a new code in Kaption." },
      { code: "another_app_unavailable", status: "403", meaning: "Connecting another AI app is not available for this account." },
      { code: "site_not_allowed", status: "403", meaning: "This website is not on the WhatsApp number's own list yet.", fix: "In Kaption: AI Connectors, Add an assistant, Your own app or website. Then sign in again." },
      { code: "invalid_address", status: "400", meaning: "The address is not a public https website.", fix: "Paste your app's https address." },
      { code: "already_supported", status: "409", meaning: "Kaption already knows this app; it connects without being added." },
      { code: "site_blocked", status: "403", meaning: "This website can't connect to Kaption." },
      { code: "too_many_sites", status: "409", meaning: "The number's own list is full.", fix: "Remove a website in Kaption first." },
      { code: "another_app_rate_limited", status: "429", meaning: "Too many attempts to connect another AI app.", fix: "Wait and try again." },
      { code: "trust_required", status: "400", meaning: "This app needs to be trusted in Kaption before it can connect." },
      { code: "unauthorized_client", status: "403", meaning: "This AI app is not allowed to connect to Kaption." },
      { code: "setup_other_number", status: "403", meaning: "This Kaption address belongs to another WhatsApp number.", fix: "Remove the connector and add Kaption again." },
      { code: "invalid_grant", status: "400", meaning: "The AI app's refresh token was refused: the connection expired or was removed in Kaption.", fix: "Connect Kaption again from the AI app." },
      { code: "setup_expired", status: "400 / 404 / 410", meaning: "The setup link expired or was already used.", fix: "Start the setup again." },
      { code: "setup_taken", status: "409", meaning: "This setup link was already claimed by another WhatsApp number." },
      { code: "phone_mismatch", status: "403", meaning: "The WhatsApp number that confirmed does not match the one signing in." },
      { code: "unknown_event", status: "400", meaning: "The setup page sent a click event the relay does not record." },
      { code: "unknown_store", status: "400", meaning: "The setup page's install click named no known store (mac, windows, chrome or edge)." },
      { code: "handshake_unavailable", status: "502", meaning: "Kaption's WhatsApp handshake service did not answer.", fix: "Try again." },
    ],
  },
  {
    id: "kaption-internal",
    title: "Kaption's own screens and services",
    intro: "Used by the Kaption extension, desktop app and Kaption's back office. Your own programs should not meet these.",
    codes: [
      { code: "invalid_account_id", status: "400", meaning: "The account id is not valid." },
      { code: "invalid_connection_id", status: "400", meaning: "The connection id is not valid." },
      { code: "invalid_permissions", status: "400", meaning: "The permissions must be {level, masking} with level read, organize or full, or {clear: true}." },
      { code: "connection_not_found", status: "404", meaning: "This account has no connection with that id." },
      { code: "invalid_phones", status: "400", meaning: "The phone list is empty, too long, or holds a number of the wrong length." },
      { code: "invalid_cycle", status: "400", meaning: "from and to must be epoch milliseconds, at most 32 days apart." },
      { code: "invalid_month", status: "400", meaning: "month must be YYYY-MM." },
      { code: "invalid_window", status: "400", meaning: "The usage window is not valid." },
      { code: "invalid_state", status: "400", meaning: "state must be claim, billed, carried, none or failed." },
      { code: "invalid_use", status: "400", meaning: "The usage request is not valid." },
      { code: "invalid_usage_batch", status: "400", meaning: "The usage batch is not valid." },
      { code: "usage_batch_too_large", status: "413", meaning: "The usage batch is larger than 64 KB." },
      { code: "invalid_lease_request", status: "400", meaning: "leaseId and valid settle rows (at most 100) are required." },
      { code: "invalid_meter_request", status: "400", meaning: "actionId and tool are required." },
      { code: "invalid_meter_settle", status: "400", meaning: "actionId and outcome are required." },
      { code: "invalid_group_admin_request", status: "400", meaning: "A valid group or community admin tool and action are required." },
      { code: "invalid_group_admin_record", status: "400", meaning: "eventId, tool, and a valid group or community admin action are required." },
      { code: "invalid_group_admin_settings", status: "400", meaning: 'level must be one of "off", "safe", "balanced", or "custom".' },
      { code: "business_required", status: "403", meaning: "Group and community administration requires Kaption Business or Business Agent." },
      { code: "circuit_breaker", status: "429", meaning: "Group and community admin actions are paused for 24 hours after a WhatsApp rate limit." },
      { code: "disabled", status: "403", meaning: "Group management is turned off in Kaption settings for this account." },
      { code: "per_call_limit", status: "400", meaning: "Too many members requested in one group-admin call (maximum 5 per call for adding members)." },
      { code: "min_gap", status: "429", meaning: "Minimum spacing between group or community creations has not elapsed yet." },
      { code: "daily_limit", status: "429", meaning: "The account's rolling 24-hour safety limit for this group-admin action was reached." },
      { code: "per_group_daily_limit", status: "429", meaning: "This group's rolling 24-hour safety limit for info, settings, or invite-link resets was reached." },
      { code: "missing_parameters", status: "400", meaning: "A required parameter is missing." },
      { code: "bad_sha256", status: "400", meaning: "sha256 must be 64 hex characters." },
      { code: "bad_size", status: "400", meaning: "The file size is out of range." },
      { code: "not_configured", status: "404", meaning: "This feature is not configured on this server." },
      { code: "unavailable", status: "503", meaning: "A dependency could not be checked; try again." },
      { code: "upstream_error", status: "502", meaning: "A service Kaption depends on answered an error." },
    ],
  },
  {
    id: "http",
    title: "General HTTP errors",
    intro: "When nothing more specific applies, the code names the HTTP status. A status not listed here gets http_<status>, e.g. http_408.",
    codes: [
      { code: "bad_request", status: "400", meaning: "The request is malformed." },
      { code: "forbidden", status: "403", meaning: "Not allowed." },
      { code: "method_not_allowed", status: "405", meaning: "This method is not supported here. The Allow header lists the ones that are." },
      { code: "not_acceptable", status: "406", meaning: "No answer in a format the request accepts." },
      { code: "conflict", status: "409", meaning: "The request conflicts with the current state." },
      { code: "gone", status: "410", meaning: "This no longer exists." },
      { code: "payload_too_large", status: "413", meaning: "The body is too large." },
      { code: "unsupported_media_type", status: "415", meaning: "The body's content type is not supported." },
      { code: "unprocessable_content", status: "422", meaning: "The body is well-formed but not valid." },
      { code: "upgrade_required", status: "426", meaning: "This endpoint expects a WebSocket upgrade." },
      { code: "internal_error", status: "500", meaning: "Something failed on Kaption's side.", fix: "Try again; if it keeps failing, write to hello@kaptionai.com." },
      { code: "not_implemented", status: "501", meaning: "Not implemented." },
      { code: "bad_gateway", status: "502", meaning: "An upstream service failed." },
      { code: "service_unavailable", status: "503", meaning: "Temporarily unavailable; try again." },
      { code: "gateway_timeout", status: "504", meaning: "An upstream service took too long." },
    ],
  },
];

/** The anchor id of a code on the developer page. Codes used in two places (e.g. unauthorized_client) share one anchor. */
export function errorAnchor(code: string): string {
  return `errors-${code}`;
}

/** Every documented code, once. */
export function documentedCodes(): Set<string> {
  return new Set(ERROR_GROUPS.flatMap((g) => g.codes.map((c) => c.code)));
}
