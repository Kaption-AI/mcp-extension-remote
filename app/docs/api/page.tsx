import type { Metadata } from "next";
import { ERROR_GROUPS, errorAnchor } from "../../../src/error-codes";

/**
 * api-mode.DOCS.1, api-mode.DOCS.5, api-mode.DOCS.7 (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — the public developer page
 * for API apps. Every problem document's `type` points here (`#errors-<code>`, src/problem.ts); one anchor per code.
 * English only, like most API references. The long-form source is docs/api-mode.md.
 */

export const metadata: Metadata = {
  title: "Kaption API: your own apps",
  description:
    "Call Kaption's WhatsApp tools from your own programs over HTTPS, with a key that stays on your computer and short, key-bound tokens.",
};

const BASE = "https://mcp.kaptionai.com";

const h2 = "mt-14 scroll-mt-24 text-2xl font-semibold text-neutral-50";
const h3 = "mt-8 scroll-mt-24 text-lg font-semibold text-neutral-100";
const p = "mt-4 leading-relaxed text-neutral-300";
const ul = "mt-4 list-disc space-y-2 pl-6 text-neutral-300";
const ol = "mt-4 list-decimal space-y-2 pl-6 text-neutral-300";
const pre = "mt-4 overflow-x-auto rounded-lg border border-neutral-800 bg-neutral-950 p-4 text-[13px] leading-relaxed text-neutral-200";
const code = "rounded bg-neutral-800 px-1 py-0.5 text-[0.9em] text-neutral-100";
const th = "border-b border-neutral-800 px-3 py-2 text-left font-semibold text-neutral-200";
const td = "border-b border-neutral-900 px-3 py-2 align-top text-neutral-300";

function C({ children }: { children: React.ReactNode }) {
  return <code className={code}>{children}</code>;
}

// A `type` link for a code this page doesn't list (http_<status> for a rare status) lands on the general section.
const UNKNOWN_ANCHOR_SCRIPT = `(function(){var h=decodeURIComponent(location.hash.slice(1));if(h.indexOf("errors-")===0&&!document.getElementById(h)){var e=document.getElementById("errors-http");if(e)e.scrollIntoView();}})();`;

export default function ApiDocsPage() {
  const seen = new Set<string>();
  return (
    <main className="min-h-screen px-5 py-16">
      <div className="mx-auto max-w-3xl">
        <a className="text-sm text-green-400 hover:text-green-300" href="/">
          ← Kaption MCP
        </a>

        <h1 className="mt-8 text-3xl font-bold text-neutral-50">Kaption API: your own apps</h1>
        <p className={p}>
          Your own programs (a dashboard, a script, a small tool an assistant wrote for you) can call the same tools Claude and
          ChatGPT use through Kaption, over HTTPS. Each program is an <strong>API app</strong> that you approve in Kaption. Its
          calls use the same Kaption MCP credits and show up in the same usage, as &ldquo;API&rdquo;.
        </p>

        <div className="mt-6 rounded-xl border border-amber-700/60 bg-amber-950/30 p-5 text-amber-100">
          <strong>API access isn&apos;t open to all accounts yet.</strong> It is opening gradually. If your account doesn&apos;t
          have it, the API answers <a className="underline" href="#errors-api_mode_off">api_mode_off</a> and Kaption doesn&apos;t
          show the API tab. For now apps can only <strong>read</strong>; sending and managing come later.
        </div>

        <nav className="mt-8 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {[
            ["#how-it-works", "How it works"],
            ["#approve", "Approve an app"],
            ["#assistants", "Rules for AI assistants"],
            ["#calling", "Calling the API"],
            ["#scopes", "Scopes and limits"],
            ["#examples", "Examples"],
            ["#errors", "Errors"],
          ].map(([href, label]) => (
            <a key={href} className="text-green-400 hover:text-green-300" href={href}>
              {label}
            </a>
          ))}
        </nav>

        <h2 id="how-it-works" className={h2}>How it works</h2>
        <ul className={ul}>
          <li>The app makes a <strong>key pair on its own computer</strong> and keeps the private key there. Kaption only ever receives the public key.</li>
          <li>You approve the app in Kaption, where you use WhatsApp. The app receives only a <strong>client id</strong>, never a password or a long-lived key.</li>
          <li>Each run, the app trades a signed, 1-minute assertion for an <strong>access token that lasts 5, 15 or 60 minutes</strong>. There are no refresh tokens.</li>
          <li>Each token is <strong>bound to a second key that lives only in the program&apos;s memory</strong> (DPoP, RFC 9449). Every call carries a fresh signed proof for that exact request, so a token copied from a log, a proxy or the network is useless.</li>
          <li>You choose what the app may do, for how long and, if you want, from which addresses. You can revoke one app, or switch every app off at once.</li>
        </ul>

        <h2 id="approve" className={h2}>Approve an app</h2>
        <ol className={ol}>
          <li>In Kaption (WhatsApp Web with the extension, or the desktop app), open <strong>AI Connectors › API</strong> and turn on <strong>Let my apps use Kaption</strong>. It is off until you turn it on.</li>
          <li>The program asks Kaption for an app (the example clients&apos; <C>init</C> does this), or an AI assistant makes the link with <a className="text-green-400 hover:text-green-300" href="#create-api-app-link">create_api_app_link</a>. You get a link and a <strong>match code</strong>.</li>
          <li>Open the link in the browser where you use WhatsApp with Kaption. <strong>Check that the match code on the screen is the same one the program showed you.</strong> If it isn&apos;t, decline: someone else made that request.</li>
          <li>Choose what the app may do (read, send, manage), how long its access lasts (30 days unless you choose otherwise; &ldquo;never&rdquo; only on purpose and only with an IP binding), how long each token lasts, and optionally the addresses it may come from. You can only narrow what was asked for, never widen it. <strong>Approve.</strong></li>
          <li>The program receives its client id and starts working.</li>
        </ol>
        <p className={p}>
          To stop an app, <strong>Revoke</strong> it in AI Connectors › API; its tokens stop on the next call. Turning off
          &ldquo;Let my apps use Kaption&rdquo; pauses every app; turning it on again resumes them.
        </p>

        <h2 id="assistants" className={h2}>Rules for AI assistants</h2>
        <p className={p}>
          Claude, ChatGPT and other assistants often build these programs. The rule is simple:
        </p>
        <div className="mt-4 rounded-xl border border-green-500/60 bg-neutral-900 p-5 text-neutral-50">
          <strong>An assistant may pass public keys and approval links. It never handles private keys, client secrets or access
          tokens (passes).</strong>
        </div>
        <ul className={ul}>
          <li>Never put a private key, client secret or access token in a chat, a URL, a commit or a log, and never ask the user to paste one.</li>
          <li>Keep the key file outside the project folder, readable only by the user (the examples use <C>~/.kaption-api/&lt;name&gt;.jwk</C>, mode <C>0600</C>), or in the system keychain.</li>
          <li>Ask for the narrowest scopes (<C>read</C> unless the task needs more) and the shortest lifetime that work. Never ask for <C>never</C> unless the user asked for it.</li>
          <li>Mint a fresh token on each run and keep it in memory only. A <C>401</C> means &ldquo;mint a new token&rdquo;, never &ldquo;retry with the old one&rdquo;.</li>
          <li>An assistant can never approve an app, widen one, or turn API access on. Only the person does that, in Kaption.</li>
        </ul>

        <h3 id="create-api-app-link" className={h3}>The create_api_app_link flow</h3>
        <p className={p}>
          Accounts with API access get an MCP tool, <C>create_api_app_link</C>, in Claude and ChatGPT. The flow keeps every
          secret on the user&apos;s computer:
        </p>
        <ol className={ol}>
          <li><strong>The app makes its own key pair locally.</strong> The assistant writes or runs the program; the program generates an ES256 (P-256) or Ed25519 key pair and saves the private key to a file only the user can read. The private key never enters the chat.</li>
          <li><strong>The assistant creates the approval link.</strong> It calls <C>create_api_app_link</C> with the app&apos;s name, the scopes and lifetime it needs, and the program&apos;s <strong>public</strong> JWK. Kaption answers an <C>approve_url</C> (valid 15 minutes), a <C>match_code</C> and a <C>request_id</C>. Without a public key, the link opens Kaption&apos;s create screen so the key is made on the user&apos;s computer.</li>
          <li><strong>The user checks the match code.</strong> They open the link where they use WhatsApp with Kaption, check the screen shows the same match code, choose the limits and approve.</li>
          <li>The program, which holds the private key, polls <C>GET {BASE}/api/v1/app-requests/&lt;request_id&gt;</C> until it gets its <C>client_id</C>, then mints its own tokens. The assistant never sees a token.</li>
        </ol>
        <p className={p}>
          The tool refuses a private key (<a className="text-green-400 hover:text-green-300" href="#errors-private_key">private_key</a>).
          The guide is also in Kaption&apos;s MCP: <C>kaption_help</C>, topic <C>api</C>.
        </p>

        <h2 id="calling" className={h2}>Calling the API</h2>
        <p className={p}>Cloud base URL: <C>{BASE}</C>.</p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr><th className={th}>Method and path</th><th className={th}>Auth</th><th className={th}>What it does</th></tr>
            </thead>
            <tbody>
              <tr><td className={td}><C>POST /api/v1/app-requests</C></td><td className={td}>none (10 per 10 min per address)</td><td className={td}>Ask for an app: <C>{"{name, scopes, public_key, lifetime?, session?, where?, tools?}"}</C> → <C>201 {"{request_id, approve_url, match_code, expires_in, poll_url, interval}"}</C></td></tr>
              <tr><td className={td}><C>GET /api/v1/app-requests/&lt;id&gt;</C></td><td className={td}>none</td><td className={td}>Poll: <C>pending</C>, <C>approved</C> with <C>client_id</C>, <C>denied</C> or <C>expired</C></td></tr>
              <tr><td className={td}><C>POST /api/v1/oauth/token</C></td><td className={td}>client assertion + DPoP proof</td><td className={td}>An access token (below)</td></tr>
              <tr><td className={td}><C>GET /api/v1/tools</C></td><td className={td}><C>Authorization: DPoP &lt;token&gt;</C> + <C>DPoP</C> proof</td><td className={td}>The tools this token may call, with their input schemas</td></tr>
              <tr><td className={td}><C>POST /api/v1/tools/&lt;tool&gt;</C></td><td className={td}><C>Authorization: DPoP &lt;token&gt;</C> + <C>DPoP</C> proof</td><td className={td}>Runs the tool with the JSON body (at most 64 KB) as arguments → <C>{"{ok: true, tool, result}"}</C></td></tr>
            </tbody>
          </table>
        </div>

        <h3 id="token" className={h3}>Getting a token</h3>
        <p className={p}><C>POST {BASE}/api/v1/oauth/token</C>, <C>Content-Type: application/x-www-form-urlencoded</C>, with a <C>DPoP</C> header:</p>
        <pre className={pre}>{`grant_type=client_credentials
client_id=kapp_…
client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer
client_assertion=<JWT signed by the app's private key>
scope=read            (optional; narrower than the app's, never wider)`}</pre>
        <p className={p}>
          The <strong>client assertion</strong> (RFC 7523) is a JWT signed with <C>ES256</C> or <C>EdDSA</C>, with <C>iss</C> = <C>sub</C> = the
          client id, <C>aud</C> = <C>{BASE}/api/v1/oauth/token</C>, <C>iat</C>, <C>exp</C> (at most 5 minutes after <C>iat</C>) and a
          unique <C>jti</C> (used once).
        </p>
        <p className={p}>
          The <strong>DPoP proof</strong> (RFC 9449) is a JWT with header <C>typ: &quot;dpop+jwt&quot;</C>, <C>alg</C> <C>ES256</C> or <C>EdDSA</C> and
          the public <C>jwk</C> of the program&apos;s in-memory DPoP key, and claims <C>htm</C> (the HTTP method), <C>htu</C> (the URL without
          query or fragment), <C>iat</C> (within 60 seconds of now), a unique <C>jti</C> and, on tool calls, <C>ath</C> =
          base64url(SHA-256(access token)). Make a new proof for every request. If the answer carries a <C>DPoP-Nonce</C> header,
          put it in the proof&apos;s <C>nonce</C> claim.
        </p>
        <pre className={pre}>{`{ "access_token": "kat_…", "token_type": "DPoP", "expires_in": 900, "scope": "read" }`}</pre>
        <p className={p}>
          Apps that cannot sign (no-code tools) may be created in Kaption with a <strong>client secret</strong>, shown once, and send{" "}
          <C>client_id</C> + <C>client_secret</C>. Without a DPoP proof they get a plain <C>Bearer</C> token, which works for anyone who
          reads it until it expires: keep the session short and bind the app to your tool&apos;s addresses when you can.
        </p>

        <h3 id="call" className={h3}>Calling a tool</h3>
        <pre className={pre}>{`POST ${BASE}/api/v1/tools/list_contacts
Authorization: DPoP kat_…
DPoP: <fresh proof with ath>
Content-Type: application/json

{"limit": 5}`}</pre>
        <p className={p}>
          Errors are <C>application/problem+json</C> (RFC 9457) with a stable <C>code</C>; each <C>type</C> links to its entry in{" "}
          <a className="text-green-400 hover:text-green-300" href="#errors">Errors</a>.
        </p>

        <h2 id="scopes" className={h2}>Scopes and limits</h2>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead><tr><th className={th}>Scope</th><th className={th}>Allows</th></tr></thead>
            <tbody>
              <tr><td className={td}><C>read</C></td><td className={td}>Every read-only tool (search, lists, analytics, contacts…)</td></tr>
              <tr><td className={td}><C>send</C></td><td className={td}><C>send_message</C>, <C>manage_scheduled_messages</C>, <C>manage_status</C> (not available yet)</td></tr>
              <tr><td className={td}><C>manage</C></td><td className={td}>Every other change: labels, notes, lists, reminders, channels, settings (not available yet)</td></tr>
            </tbody>
          </table>
        </div>
        <ul className={ul}>
          <li>An app can also be limited to an exact list of tools. The tools are the ones your Kaption MCP serves, with the same plans and private-chat rules.</li>
          <li>Access lifetime: 1 hour, 24 hours, 7 days, <strong>30 days (default)</strong>, 90 days, or never (confirmed in words, IP-bound).</li>
          <li>Each token: 5, <strong>15 (default)</strong> or 60 minutes, never past the app&apos;s expiry.</li>
          <li>At most 10 active apps per account; an IP binding holds up to 10 addresses or ranges.</li>
          <li>60 calls a minute and 1,000 an hour per app; 30 tokens a minute per app. Every call counts toward the account&apos;s MCP credits, like a call from Claude or ChatGPT.</li>
          <li>Every token request and call is in the account&apos;s audit log for 30 days (time, app, tool, outcome, address, duration), never the arguments, the answer or a credential.</li>
        </ul>

        <h2 id="examples" className={h2}>Examples</h2>
        <p className={p}>
          Two small clients, TypeScript (Node 20+, no dependencies) and Python (3.10+, <C>cryptography</C>), are in the{" "}
          <a className="text-green-400 hover:text-green-300" href="https://github.com/Kaption-AI/mcp-extension-remote/tree/main/examples/api-client">
            examples/api-client
          </a>{" "}
          folder. Both make the key pair locally, keep the private key in <C>~/.kaption-api/&lt;name&gt;.jwk</C> (mode <C>0600</C>), never
          print a key or a token, and make a fresh in-memory DPoP key on each run.
        </p>
        <pre className={pre}>{`node kaption-api.mjs init  --name "Newsletter panel" --scopes read   # prints the approval link + match code, waits
node kaption-api.mjs token --name "Newsletter panel"                 # mints; prints only expires_in
node kaption-api.mjs tools --name "Newsletter panel"                 # what this app may call
node kaption-api.mjs call  --name "Newsletter panel" list_contacts '{"limit": 5}'`}</pre>

        <h2 id="errors" className={h2}>Errors</h2>
        <p className={p}>
          Every error the server shapes itself is an RFC 9457 problem document with a stable, snake_case <C>code</C>. Branch on the
          code, not on the text. Its <C>type</C> is <C>{BASE}/docs/api#errors-&lt;code&gt;</C>, the entry below.
        </p>
        <pre className={pre}>{`{
  "type": "${BASE}/docs/api#errors-invalid_token",
  "title": "Unauthorized",
  "status": 401,
  "detail": "The access token is missing, invalid or expired. Mint a new one.",
  "code": "invalid_token"
}`}</pre>

        {ERROR_GROUPS.map((group) => (
          <section key={group.id}>
            <h3 id={`errors-${group.id}`} className={h3}>{group.title}</h3>
            {group.intro ? <p className={p}>{group.intro}</p> : null}
            <dl className="mt-4 divide-y divide-neutral-900 rounded-xl border border-neutral-800">
              {group.codes.map((entry) => {
                const first = !seen.has(entry.code);
                seen.add(entry.code);
                return (
                  <div key={entry.code} id={first ? errorAnchor(entry.code) : undefined} className="scroll-mt-24 px-4 py-3 target:bg-neutral-800">
                    <dt className="flex flex-wrap items-baseline gap-x-3">
                      <a href={`#${errorAnchor(entry.code)}`} className="font-mono text-sm text-green-300 hover:text-green-200">
                        {entry.code}
                      </a>
                      <span className="text-xs text-neutral-500">HTTP {entry.status}</span>
                    </dt>
                    <dd className="mt-1 text-sm leading-relaxed text-neutral-300">
                      {entry.meaning}
                      {entry.fix ? <span className="text-neutral-400"> {entry.fix}</span> : null}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        ))}

        <p className="mt-14 text-sm text-neutral-500">
          Questions: <a className="text-green-400 hover:text-green-300" href="mailto:hello@kaptionai.com">hello@kaptionai.com</a>.
        </p>
      </div>
      <script dangerouslySetInnerHTML={{ __html: UNKNOWN_ANCHOR_SCRIPT }} />
    </main>
  );
}
