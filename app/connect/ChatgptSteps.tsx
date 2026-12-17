"use client";

/**
 * mcp-connect-flow.CHATGPT.8-11 — what the go=1 page for ChatGPT shows once the code is remembered. ChatGPT has no
 * one-click form like claude.ai's, so the page stays: the address with Copy, ChatGPT's steps (Developer mode first, as
 * Create only shows with it on), Open ChatGPT settings in a new tab, and Claude as the one-click way out.
 */
import { useState } from "react";
import { useI18n } from "../LanguageProvider";
import { CHATGPT_STEP_KEYS, claudePrefillUrl } from "@/src/connect-flow-v2";

/** address: the number's connector address; openUrl: goDestination("chatgpt", …), ChatGPT's connector settings. */
export default function ChatgptSteps({ address, openUrl }: { address: string; openUrl: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div data-testid="connect-chatgpt-steps">
      {/* CHATGPT.8 */}
      <p className="text-sm text-neutral-400 mb-5 leading-relaxed">{t("connect.chatgpt_intro")}</p>
      <div className="rounded-lg border border-green-500/40 bg-neutral-950 p-3.5">
        <label htmlFor="chatgptAddress" className="block text-[13px] text-neutral-400 mb-1.5">
          {t("connect.address_label")}
        </label>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            id="chatgptAddress"
            data-testid="connect-chatgpt-address"
            readOnly
            value={address}
            onFocus={(e) => e.currentTarget.select()}
            className="flex-1 min-w-0 w-full px-3 py-2.5 rounded-lg border border-neutral-700 bg-neutral-900 text-neutral-50 text-xs sm:text-sm font-mono outline-none"
          />
          <button
            type="button"
            data-testid="connect-chatgpt-copy"
            onClick={() => { void copy(); }}
            className="px-4 py-2.5 rounded-lg bg-green-500 text-neutral-950 text-sm font-semibold hover:bg-green-600 whitespace-nowrap"
          >
            {copied ? t("connect.chatgpt_copied") : t("connect.chatgpt_copy")}
          </button>
        </div>
      </div>
      {/* CHATGPT.9 */}
      <ol className="mt-5 flex flex-col gap-2 text-sm text-neutral-300 list-decimal pl-5" data-testid="connect-chatgpt-step-list">
        {CHATGPT_STEP_KEYS.map((step) => <li key={step}>{t(step)}</li>)}
      </ol>
      {/* CHATGPT.10 — a new tab, so these steps stay open next to ChatGPT. */}
      <a
        href={openUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="connect-chatgpt-open"
        onClick={() => { void copy(); }}
        className="block text-center w-full py-3 rounded-lg bg-green-500 text-neutral-950 font-semibold text-sm mt-6 hover:bg-green-600"
      >
        {t("connect.chatgpt_open")}
      </a>
      {/* CHATGPT.11 — no Developer mode or Create (plan, workspace): Claude takes the same address in one click. */}
      <p className="text-xs text-neutral-500 mt-4 leading-relaxed">
        {t("connect.chatgpt_help")}{" "}
        <a
          href={claudePrefillUrl(address)}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="connect-chatgpt-use-claude"
          className="text-green-400 font-semibold underline underline-offset-2 hover:text-green-300"
        >
          {t("connect.chatgpt_use_claude")}
        </a>
      </p>
    </div>
  );
}
