"use client";

/**
 * mcp-connect-flow.SETUP_SIGNIN.8 — a code the relay shows, selectable as one piece, with a Copy button that says
 * "Copied" for a moment (announced to screen readers). A real <button>, so Tab + Enter/Space work.
 */
import { useEffect, useRef, useState } from "react";
import { useI18n } from "./LanguageProvider";
import { COPIED_MS, copyText } from "@/src/copy-code";

function execCopy(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand("copy");
  } finally {
    area.remove();
  }
}

export default function CopyCode({
  code,
  codeClassName,
  testId,
}: {
  code: string;
  codeClassName: string;
  testId?: string;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  async function copy() {
    const ok = await copyText(code, { clipboard: navigator.clipboard, execCopy });
    if (!ok) return;
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <div className="flex items-center gap-3">
      <p className={`select-all min-w-0 ${codeClassName}`} data-testid={testId}>{code}</p>
      <button
        type="button"
        onClick={() => { void copy(); }}
        className="shrink-0 px-3.5 py-2 rounded-lg bg-neutral-800 text-neutral-50 text-sm font-semibold hover:bg-neutral-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-green-500"
        data-testid={testId ? `${testId}-copy` : undefined}
      >
        <span aria-live="polite">{copied ? t("connect.copied") : t("connect.copy")}</span>
      </button>
    </div>
  );
}
