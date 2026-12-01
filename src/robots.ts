/**
 * robots.txt for the MCP hostnames. Crawlers may read the home page, the public discovery documents and the brand
 * icons; everything else is the MCP API (/mcp, /sse, /authorize, /token, /ws, /ext, ...), which has nothing to index.
 */
export const ROBOTS_PATH = "/robots.txt";

export const ROBOTS_TXT = [
  "User-agent: *",
  "Allow: /$",
  "Allow: /.well-known/",
  "Allow: /brand/",
  "Allow: /icon.png",
  "Allow: /transparency",
  "Disallow: /",
  "",
].join("\n");

export function robotsResponse(method: string): Response {
  return new Response(method === "HEAD" ? null : ROBOTS_TXT, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
