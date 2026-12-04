# Kaption API mode: your own apps

Spec: Kaption-AI monorepo `features/mcp/api-mode.feature.yaml` (api-mode.DOCS.1-4); design and alternatives:
`features/mcp/api-mode.architecture.md`. The public page is https://mcp.kaptionai.com/docs/api (`app/docs/api/page.tsx`);
API access itself is not open to all accounts yet.

Your own programs (a dashboard, a script, a small tool Claude wrote for you) can call the same tools Claude and ChatGPT
use through Kaption, over HTTPS. Each program is an **API app** you approve in Kaption. Calls use the same Kaption
credits as Claude and ChatGPT and show up in the same usage, as "API".

What makes it safe:

- The app keeps a **private key on its own computer**. Kaption stores only the public key.
- The app trades a signed, 1-minute assertion for an **access token that lasts 5, 15 or 60 minutes**.
- Each token is **bound to a second key that lives only in the program's memory** (DPoP). Every call carries a fresh
  signed proof for that exact request, so a token copied from a log, a proxy or the network cannot be used.
- You choose what the app may do, for how long, and (optionally) from which addresses. You can switch all apps off at
  once, or revoke one.

## For a person

1. In Kaption (WhatsApp Web with the extension, or the desktop app), open **AI Connectors › API** and turn **API
   access** on.
2. Run the example client's `init` (below), or ask Claude to make an approval link. You get a link and a match code
   like `ABCD-2345`.
3. Open the link in the browser where you use WhatsApp with Kaption. Check that the match code is the same, choose what
   the app may do (**read**, **send**, **manage**), how long its access lasts (30 days unless you choose; "never" only
   on purpose and only with an IP binding), the session length, and optionally the addresses it may come from.
   **Approve.** You can only narrow what was asked for, never widen it.
4. The program receives only its **client id** and starts working.

To stop an app: **Revoke** it in AI Connectors › API (its tokens stop on the next call), or turn API access off (every
app pauses; turning it on again resumes them).

## For an AI agent

Follow these rules exactly (api-mode.DOCS.3):

- **Never** put a private key, client secret or access token into a chat, a URL, a commit or a log. Never ask the user
  to paste one.
- Keep the key file **outside the project folder**, mode `0600` (the examples use `~/.kaption-api/<name>.jwk`), or in
  the OS keychain.
- Ask for the **narrowest scopes** (`read` unless the task needs more) and the **shortest lifetime** that work. Never
  ask for `never` unless the user asked for it.
- **Mint a fresh token per run**; keep it in memory only. A `401` means "mint a new token", never "retry with the old
  token".
- To get an app approved: run the example's `init` and give the user the link and match code it prints, or call the
  MCP tool `create_api_app_link` with the program's **public** key. You can never approve an app or turn API access on
  yourself.

## Scopes

| Scope | Allows |
|---|---|
| `read` | Every read-only tool (search, lists, analytics, contacts…) |
| `send` | `send_message`, `manage_scheduled_messages`, `manage_status` |
| `manage` | Every other change (labels, notes, lists, reminders, channels and channel posts, settings…) |

**Read only at first.** API apps can only `read` for now; `send` and `manage` are refused (`403 scope_not_available`)
until they open to everyone. Any Kaption plan can use API apps; every tool call counts toward the account's MCP credits,
exactly like a call from Claude or ChatGPT.

An app can also be limited to an exact list of tools. The tools are the same ones your Kaption MCP serves (the same
flags, plans and private chats); sending also follows "Connected AI can send messages" and your send limits.

## Endpoints (cloud: `https://mcp.kaptionai.com`)

The local hub (`http://127.0.0.1:7866`) uses the same requests without `/api/v1` (`/oauth/token`, `/tools/<tool>`).

| Method and path | Auth | What it does |
|---|---|---|
| `POST /api/v1/app-requests` | none (10 per 10 min per address) | Ask for an app: `{name, scopes, public_key, lifetime?, session?, where?, tools?}` → `201 {request_id, approve_url, match_code, expires_in: 900, poll_url, interval}` |
| `GET /api/v1/app-requests/<id>` | none | Poll: `{status: "pending", expires_in}`, `{status: "approved", client_id}`, `{status: "denied"}` or `{status: "expired"}` |
| `GET /api/approve/<id>` | none | Redirects to `https://web.whatsapp.com/#kaption-api-approve=<id>`, where Kaption opens the approval screen |
| `POST /api/v1/oauth/token` | client assertion or secret + `DPoP` proof | Access token (below) |
| `GET /api/v1/tools` | `Authorization: DPoP <token>` + `DPoP` proof | The tools this token may call: name, title, description, input schema, read-only, scope |
| `POST /api/v1/tools/<tool>` | `Authorization: DPoP <token>` + `DPoP` proof | Runs the tool with the JSON body (≤ 64 KB) as arguments → `{ok: true, tool, result}` |

Kaption's own screens use `/ext/api-apps*` with the extension's session (list, create, revoke, switch, audit, approve).

### Getting a token

`POST /api/v1/oauth/token`, `Content-Type: application/x-www-form-urlencoded`:

```
grant_type=client_credentials
client_id=kapp_…
client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer
client_assertion=<JWT signed by the app's key>
scope=read            (optional; narrower than the app's, never wider)
```

Header `DPoP: <proof>`. The **client assertion** (RFC 7523) is a JWT with `alg` `ES256` or `EdDSA` and claims
`iss` = `sub` = the client id, `aud` = `https://mcp.kaptionai.com/api/v1/oauth/token`, `iat`, `exp` (at most 5 minutes
after `iat`) and a unique `jti` (used once).

The **DPoP proof** (RFC 9449) is a JWT with header `typ: "dpop+jwt"`, `alg` `ES256` or `EdDSA` and the public `jwk` of
the program's in-memory DPoP key, and claims `htm` (the HTTP method), `htu` (the URL without query or fragment), `iat`
(within 60 seconds of now), a unique `jti` and, on tool calls, `ath` = base64url(SHA-256(access token)). Make a new
proof for every request.

Answer (never cached, no refresh token):

```json
{ "access_token": "kat_…", "token_type": "DPoP", "expires_in": 900, "scope": "read" }
```

Apps that cannot sign may be created with a **client secret** (shown once in Kaption) and send `client_id` +
`client_secret` in the form or as HTTP Basic. They may leave out the DPoP proof and get a plain `Bearer` token (no
IP binding is required, so no-code tools such as n8n and Zapier can use it). Such a token works for anyone who reads it
until it expires: keep the session short, and bind the app to your tool's addresses when you can.

### Errors

Every code has its own entry at https://mcp.kaptionai.com/docs/api#errors-<code> (the problem's `type`; the list is
`src/error-codes.ts`, and `src/error-codes.test.ts` fails when a code in the source is missing from it).

Token endpoint (RFC 6749 §5.2 JSON `{error, error_description}`):

| Status | `error` | Meaning |
|---|---|---|
| 400 | `invalid_request`, `unsupported_grant_type`, `invalid_scope` | Malformed request, other grant, or a scope wider than the app's |
| 400 | `invalid_dpop_proof` / `use_dpop_nonce` | Missing, invalid or replayed proof / send the nonce from the `DPoP-Nonce` header |
| 400 | `unauthorized_client` | The app works on this computer only (hub) |
| 400 | `credential_in_url` | A credential was put in the URL; nothing was used |
| 401 | `invalid_client` | Authentication failed (unknown, wrong key or secret, replayed assertion, expired or revoked app — never says which) |
| 403 | `api_access_off`, `api_mode_off`, `ip_not_allowed` | Switch off, API mode not available, or an address outside the app's binding |
| 429 | `rate_limited` | More than 30 tokens a minute for the app (`Retry-After`) |

Tool calls (RFC 9457 problem JSON with `code`):

| Status | `code` | Meaning |
|---|---|---|
| 400 | `credential_in_url`, `invalid_json` | Credential in the URL; arguments not a JSON object |
| 401 | `invalid_token`, `invalid_dpop_proof` | Mint a new token (`WWW-Authenticate: DPoP error="…"`) |
| 403 | `api_access_off`, `api_mode_off`, `ip_not_allowed`, `insufficient_scope`, `account_disabled` | Refused before WhatsApp |
| 404 | `unknown_tool` | Not a tool this account's MCP serves |
| 413 | `body_too_large` | Arguments over 64 KB |
| 429 | `rate_limited`, `credits_exhausted`, `plan_limit` | 60 calls a minute / 1,000 an hour per app, or the plan's credits are used up |
| 503 | `whatsapp_offline`, `metering_unavailable` | Open WhatsApp with Kaption; or API calls paused while metering is set up |
| 504 | `timeout` | The call took too long |

## Example clients

Both make an ES256 key pair, keep the private key in `~/.kaption-api/<name>.jwk` (mode `0600`), never print a key or a
token, and make a fresh in-memory DPoP key for each run.

- TypeScript (Node 20+, no dependencies): `examples/api-client/typescript/kaption-api.mjs`
- Python (3.10+, `pip install cryptography`): `examples/api-client/python/kaption_api.py`

```
node kaption-api.mjs init  --name "Newsletter panel" --scopes read   # prints the approval link + match code, waits
node kaption-api.mjs token --name "Newsletter panel"                 # mints; prints only expires_in
node kaption-api.mjs tools --name "Newsletter panel"                 # what this app may call
node kaption-api.mjs call  --name "Newsletter panel" list_contacts '{"limit": 5}'
```

The Python client takes the same commands (`python3 kaption_api.py init --name …`). Add `--base-url
http://127.0.0.1:7866` to use the hub on this computer.

The builders in both examples are tested against the relay's own verifier (`src/api-examples.test.ts`).

## Limits and lifetimes

- Access lifetime: 1 hour, 24 hours, 7 days, **30 days (default)**, 90 days, or never (confirmed in words, IP-bound).
- Session (each token): 5, **15 (default)** or 60 minutes, never past the app's expiry.
- At most 10 active apps per account; IP binding up to 10 addresses or ranges (not `/0`).
- Every call and token request is in the account's audit log (time, app, tool, outcome, address, duration — never the
  arguments, answer, assertion or token), kept 30 days.

## Not built yet

- The hub's API-mode endpoints (HUB.5-8) and Kaption's screens (UI) are separate changes.
- `POST /api/v1/mcp` (MCP JSON-RPC for API apps, CALL.9) and events (EVENTS) are later phases.
