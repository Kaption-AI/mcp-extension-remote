/**
 * Glama connector ownership claim (https://glama.ai/mcp/connectors/io.github.Kaption-AI/mcp-extension-remote).
 * Glama re-checks it daily, so it must stay published. The token is bound to our Glama account and is public by
 * design (Glama: "contains no personal information"). Served at the host root and under the /mcp endpoint, the
 * two places Glama looks, without sign-in or redirect.
 */
export const GLAMA_CLAIM_PATHS = new Set(["/.well-known/glama.json", "/mcp/.well-known/glama.json"]);

export const GLAMA_CLAIM = {
  $schema: "https://glama.ai/mcp/schemas/connector.json",
  claim: "glama_claim_SyVPRpg0k6Q9fY3vqTesZ_OiM2qzNtE7",
};

export function glamaClaimResponse(method: string): Response {
  return new Response(method === "HEAD" ? null : JSON.stringify(GLAMA_CLAIM, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
