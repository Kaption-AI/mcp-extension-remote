/**
 * mcp.RELAY_FILES — LOCAL TESTS ONLY (`npm run dev:files`, never deployed: production builds start from
 * scripts/wrap-worker.mjs, which does not import this file). The relay's real /files routes and MediaFiles Durable
 * Object on Miniflare's local R2, plus /dev/offer, which hands out what a download_media call would carry
 * (kaption.media_links) so the extension's dev hook and scripts/e2e-media-links.mjs can run the link route end to end.
 */
import { createLinkFromBytes, handleFilesRequest, mediaLinksOffer, MediaFiles } from "../src/media-links";
import type { Env } from "../src/types";

export { MediaFiles };

export default {
  async fetch(request: Request, env: Env & { DEV_OFFERS?: string }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/dev/offer" && env.DEV_OFFERS === "1") {
      const account = url.searchParams.get("account") || "dev-account";
      return Response.json(await mediaLinksOffer(env, account), { headers: { "Access-Control-Allow-Origin": "*" } });
    }
    // chatgpt-files.DOWNLOAD.1 — the body becomes a link the way a ChatGPT session's download does.
    if (url.pathname === "/dev/small-link" && request.method === "POST" && env.DEV_OFFERS === "1") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      return Response.json(await createLinkFromBytes(env, "e2e-account", bytes, { filename: "invoice é.pdf", mimetype: "application/pdf" }));
    }
    // How many objects the bucket holds (the expiry check: the link's alarm deletes its object).
    if (url.pathname === "/dev/objects" && env.DEV_OFFERS === "1") {
      const listed = await (env.FILES as R2Bucket).list({ prefix: "links/" });
      return Response.json({ objects: listed.objects.length });
    }
    return (await handleFilesRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
};
