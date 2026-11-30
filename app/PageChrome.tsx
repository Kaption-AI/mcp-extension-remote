"use client";

/**
 * The kaptionai.com header look for the relay's pages: the Kaption mark, the KAPTION wordmark and an MCP tag.
 * Decorative chrome only (no links, no controls). The landing page (/) draws its own header with the same Brand.
 */
import { usePathname } from "next/navigation";

export function Brand({ product = "MCP" }: { product?: string }) {
  return (
    <span className="flex items-center gap-2.5">
      <img src="/icon.png" alt="" width={34} height={34} className="rounded-full" />
      <span className="text-[19px] font-black uppercase tracking-[-0.04em] text-neutral-50">Kaption</span>
      <span className="k-label k-tag rounded-[2px] px-1.5 py-1 text-[10.5px] leading-none">
        {product}
      </span>
    </span>
  );
}

/** The brand bar above every page except the landing, which has its own header. */
export default function PageChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname === "/") return <>{children}</>;
  return (
    <>
      <header className="k-bar">
        <div className="mx-auto flex h-full w-full max-w-[1200px] items-center px-5">
          <Brand />
        </div>
      </header>
      <div className="k-under-bar">{children}</div>
    </>
  );
}
