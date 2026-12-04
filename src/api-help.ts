/**
 * api-mode.DOCS.1, api-mode.DOCS.3 (Kaption-AI monorepo: features/mcp/api-mode.feature.yaml) — kaption_help topic "api": how a
 * person or an AI agent connects their own program to Kaption, with the safety rules. Answered by the relay itself (the
 * extension's guides do not have it yet), only for accounts API mode is on for; the full page is docs/api-mode.md.
 */

export const API_TOPIC = {
  id: "api",
  title: "Your own apps (API)",
  summary: "Connect your own dashboard or script to Kaption with a key that stays on your computer.",
};

export const API_GUIDE_TEXT = `# Your own apps (API)

Your own programs (a dashboard, a small script, a tool an assistant wrote for you) can call the same tools Claude and ChatGPT use, over HTTPS. Their calls use the same Kaption credits, on any plan. For now apps can only read; sending and managing come later.

## Turn it on

In Kaption, open AI Connectors, then API, and turn on API access. It is off until you turn it on, and turning it off stops every app at once.

## Approve an app

1. The program makes a key pair on your computer and keeps the private key in a file only you can read.
2. It asks Kaption for an app (or an assistant gives you a link with create_api_app_link) and shows you a link and a match code like ABCD-2345.
3. Open the link where you use WhatsApp with Kaption. Check that the match code is the same, choose what the app may do (read, send, manage), how long its access lasts (30 days unless you choose otherwise) and, if you want, the addresses it may come from. Approve.
4. The program receives only its client id. It never receives a password or a long-lived key.

## How the program calls

- It signs a short assertion with its private key and asks https://mcp.kaptionai.com/api/v1/oauth/token for an access token (client credentials with private_key_jwt). Each token lasts 5, 15 or 60 minutes.
- Each token is bound to a second key that lives only in the program's memory (DPoP). Every call carries a fresh signed proof, so a token copied from a log is useless.
- Calls go to POST https://mcp.kaptionai.com/api/v1/tools/<tool> with the tool's arguments as JSON. GET https://mcp.kaptionai.com/api/v1/tools lists what the app may call.
- Ready examples (TypeScript and Python): init, token, call.
- The full reference, with every error code: https://mcp.kaptionai.com/docs/api

## Safety rules for assistants and developers

- An assistant may pass public keys and approval links. It never handles private keys, client secrets or access tokens.
- Never put a private key, client secret or access token in a chat, a URL, a commit or a log.
- Keep the key file outside the project folder, readable only by you (or in the system keychain).
- Ask for the narrowest scopes and the shortest lifetime that work; never ask for "never expires" unless the user asks for it.
- Mint a fresh token each run. A 401 answer means "mint a new token", never "retry with the old one".
- Revoke an app you no longer use in AI Connectors, then API.
`;

const isApiTopic = (args: unknown) => (args as { topic?: unknown })?.topic === API_TOPIC.id;

/** kaption_help "read" with topic "api": the guide, answered here. null for anything else. */
export function apiHelpRead(args: unknown): { id: string; title: string; text: string } | null {
  if ((args as { action?: unknown })?.action !== "read" || !isApiTopic(args)) return null;
  return { id: API_TOPIC.id, title: API_TOPIC.title, text: API_GUIDE_TEXT };
}

/** kaption_help "list": the extension's topics plus "api". Any other answer, or one it can't read, is unchanged. */
export function withApiTopic<T>(args: unknown, answer: T): T {
  try {
    if ((args as { action?: unknown })?.action !== "list") return answer;
    const parsed: any = typeof answer === "string" ? JSON.parse(answer) : answer;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.topics)) return answer;
    if (parsed.topics.some((t: any) => t?.id === API_TOPIC.id)) return answer;
    const next = { ...parsed, topics: [...parsed.topics, API_TOPIC] };
    return (typeof answer === "string" ? JSON.stringify(next) : next) as T;
  } catch {
    return answer;
  }
}
