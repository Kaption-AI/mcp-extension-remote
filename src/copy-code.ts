/**
 * mcp-connect-flow.SETUP_SIGNIN.8 — Copy next to every code the relay shows (owner, 2026-11-30: "When you're showing
 * these codes, you should have the button to copy directly"). No React here, so tests can check it exactly.
 */

/** How long the button says "Copied" before it says "Copy" again. */
export const COPIED_MS = 2000;

export interface ClipboardHost {
  clipboard?: { writeText?: (text: string) => Promise<void> } | null;
  /** Fallback where the async clipboard is missing or refused (older browsers, http, a denied permission). */
  execCopy?: (text: string) => boolean;
}

/** Copies `text`; true when it reached the clipboard. Never throws. */
export async function copyText(text: string, host: ClipboardHost): Promise<boolean> {
  if (!text) return false;
  const write = host.clipboard?.writeText;
  if (typeof write === "function") {
    try {
      await write.call(host.clipboard, text);
      return true;
    } catch {
      /* fall through to the fallback */
    }
  }
  try {
    return host.execCopy ? host.execCopy(text) : false;
  } catch {
    return false;
  }
}
