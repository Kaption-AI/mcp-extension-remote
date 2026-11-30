"use client";

/**
 * mcp-connect-flow.SETUP_SIGNIN.2-7 — the sign-in page for a /mcp?setup=<ID> address (the website's "Add to Claude"):
 * "Open Kaption to finish". Kaption approves (the desktop app through kaption://claim, the extension in this browser,
 * or the setup code typed on another computer); this page asks the relay every 2 seconds and, once approved, finishes
 * the sign-in with no further click. Today's Kaption code field stays under "Have a Kaption code?".
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../LanguageProvider";
import CopyCode from "../CopyCode";
import {
  CHROME_STORE_URL,
  DOWNLOAD_MAC_URL,
  DOWNLOAD_WINDOWS_URL,
  EXTRA_EXTENSION_ID_KEY,
  KAPTION_EXTENSION_IDS,
  NO_APP_AFTER_MS,
  POLL_MS,
  SETUP_PING,
  SETUP_SHOW,
  SHOW_WAIT_MS,
  claimLink,
} from "@/src/setup-id-links";

type Started = { attempt: string; code: string; app: string; expiresAt: number; maskedOwner: string | null };
type Phase = "starting" | "ready" | "done" | "expired" | "error";

interface ChromeRuntime {
  sendMessage: (id: string, message: unknown, callback: (answer: unknown) => void) => void;
  lastError?: unknown;
}

function runtime(): ChromeRuntime | null {
  const chrome = (globalThis as { chrome?: { runtime?: ChromeRuntime } }).chrome;
  return chrome?.runtime && typeof chrome.runtime.sendMessage === "function" ? chrome.runtime : null;
}

function extensionIds(): string[] {
  let extra: string | null = null;
  try { extra = window.localStorage.getItem(EXTRA_EXTENSION_ID_KEY); } catch { extra = null; }
  const ids: string[] = [...KAPTION_EXTENSION_IDS];
  if (extra && /^[a-p]{32}$/.test(extra)) ids.unshift(extra);
  return ids;
}

/** SETUP_APP.3 — the first Kaption extension in this browser that answers the ping, or null. */
function sendTo(id: string, message: unknown, ms = 1500): Promise<unknown> {
  const rt = runtime();
  if (!rt) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), ms);
    try {
      rt.sendMessage(id, message, (answer) => {
        window.clearTimeout(timer);
        void rt.lastError; // read, so Chrome doesn't log "Unchecked runtime.lastError"
        resolve(answer ?? null);
      });
    } catch {
      window.clearTimeout(timer);
      resolve(null);
    }
  });
}

async function findExtension(): Promise<string | null> {
  if (!runtime()) return null;
  for (const id of extensionIds()) {
    const answer = (await sendTo(id, { type: SETUP_PING }, 800)) as { ok?: unknown } | null;
    if (answer && answer.ok === true) return id;
  }
  return null;
}

export default function SetupSignIn({
  setupId,
  oauthReqInfo,
  fallback,
}: {
  setupId: string;
  oauthReqInfo: string;
  /** SETUP_SIGNIN.5 — today's Kaption code field. */
  fallback: React.ReactNode;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<Phase>("starting");
  const [started, setStarted] = useState<Started | null>(null);
  const [extension, setExtension] = useState<string | null>(null);
  const [asked, setAsked] = useState<"desktop" | "extension" | null>(null);
  const [noApp, setNoApp] = useState(false);
  const [extFailed, setExtFailed] = useState(false);
  const [showFallback, setShowFallback] = useState(false);
  const blurred = useRef(false);

  // SETUP_SIGNIN.7 — one attempt for this opening.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/authorize/setup/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ setup: setupId, oauthReqInfo }),
        });
        const data = (await res.json()) as Partial<Started>;
        if (!alive) return;
        if (!res.ok || typeof data.attempt !== "string") {
          setPhase(res.status === 404 || res.status === 410 ? "expired" : "error");
          return;
        }
        setStarted(data as Started);
        setPhase("ready");
      } catch {
        if (alive) setPhase("error");
      }
    })();
    void findExtension().then((id) => { if (alive) setExtension(id); });
    return () => { alive = false; };
  }, [setupId, oauthReqInfo]);

  // SETUP_SIGNIN.6 — every 2 seconds until Kaption approves; then back to the app with no further click.
  useEffect(() => {
    if (phase !== "ready" || !started) return undefined;
    let alive = true;
    let timer = 0;
    const tick = async () => {
      try {
        const res = await fetch("/authorize/setup/poll", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ attempt: started.attempt, oauthReqInfo }),
        });
        const data = (await res.json()) as { status?: string; redirectTo?: string };
        if (!alive) return;
        if (res.ok && data.status === "done" && data.redirectTo) {
          setPhase("done");
          window.location.assign(data.redirectTo);
          return;
        }
        if (!res.ok && (res.status === 410 || res.status === 403)) {
          setPhase("expired");
          return;
        }
      } catch {
        // A passing network error: ask again.
      }
      if (alive) timer = window.setTimeout(tick, POLL_MS);
    };
    timer = window.setTimeout(tick, POLL_MS);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [phase, started, oauthReqInfo]);

  useEffect(() => {
    const onBlur = () => { blurred.current = true; };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);

  // SETUP_SIGNIN.2-3 — the desktop app's link; a page that keeps focus means the app is probably not installed.
  const openApp = useCallback(() => {
    if (!started) return;
    setAsked("desktop");
    blurred.current = false;
    window.location.href = claimLink(setupId, started.attempt);
    window.setTimeout(() => {
      if (!blurred.current && document.hasFocus()) setNoApp(true);
    }, NO_APP_AFTER_MS);
  }, [setupId, started]);

  // SETUP_APP.3 — the extension in this browser shows the prompt in WhatsApp Web.
  const askExtension = useCallback(async () => {
    if (!started || !extension) return;
    setAsked("extension");
    setExtFailed(false);
    // The extension may open WhatsApp Web first and wait up to a minute for its Kaption bar (mcpSetupExternal.ts).
    const answer = (await sendTo(extension, { type: SETUP_SHOW, setup: setupId, attempt: started.attempt }, SHOW_WAIT_MS)) as { ok?: unknown } | null;
    if (!answer || answer.ok !== true) setExtFailed(true);
  }, [extension, setupId, started]);

  const app = started?.app ?? "Claude";
  const card = "bg-neutral-900 border border-neutral-800 rounded-xl p-8 max-w-[440px] w-full";
  const primary = "w-full py-3 rounded-lg border-none bg-green-500 text-neutral-950 font-semibold text-sm cursor-pointer hover:bg-green-600 disabled:opacity-50";
  const secondary = "w-full py-2.5 rounded-lg border border-neutral-700 bg-transparent text-neutral-100 text-sm cursor-pointer hover:border-neutral-500 text-center block";

  if (showFallback) {
    return (
      <div className="flex flex-col items-center gap-3 w-full max-w-[440px]">
        {fallback}
        <button type="button" className="text-sm text-green-400 hover:underline" data-testid="setup-back" onClick={() => setShowFallback(false)}>
          {t("setup.back")}
        </button>
      </div>
    );
  }

  if (phase === "expired" || phase === "error") {
    return (
      <div className={card} data-testid="setup-expired">
        <h1 className="text-xl mb-2 text-neutral-50">{t(phase === "expired" ? "setup.expired_title" : "setup.error_title")}</h1>
        <p className="text-sm text-neutral-400 mb-6 leading-relaxed">{t(phase === "expired" ? "setup.expired_body" : "setup.error_body")}</p>
        <button type="button" className="text-sm text-green-400 hover:underline" onClick={() => setShowFallback(true)}>
          {t("setup.have_kaption_code")}
        </button>
      </div>
    );
  }

  return (
    <div className={card} data-testid="setup-signin">
      <h1 className="text-xl mb-2 text-neutral-50">{t(noApp && asked === "desktop" && !extension ? "setup.install_title" : "setup.title")}</h1>
      <p className="text-sm text-neutral-400 mb-6 leading-relaxed">
        {phase === "done" ? t("setup.done", { app }) : t("setup.body", { app })}
      </p>
      {started?.maskedOwner && <p className="text-xs text-neutral-500 -mt-4 mb-5" data-testid="setup-owner">{t("setup.owner", { masked: started.maskedOwner })}</p>}

      <div className="flex flex-col gap-2.5">
        {extension && (
          <button type="button" className={primary} disabled={!started} data-testid="setup-open-extension" onClick={() => { void askExtension(); }}>
            {t("setup.open_whatsapp_web")}
          </button>
        )}
        <button type="button" className={extension ? secondary : primary} disabled={!started} data-testid="setup-open-app" onClick={openApp}>
          {t("setup.open_app")}
        </button>
      </div>

      {asked && phase === "ready" && (
        <p className="text-sm text-neutral-300 mt-4 flex items-center gap-2" role="status" data-testid="setup-waiting">
          <span className="inline-block w-3 h-3 rounded-full border-2 border-green-500 border-t-transparent animate-spin" aria-hidden="true" />
          {t(asked === "extension" ? "setup.waiting_extension" : "setup.waiting_app")}
        </p>
      )}
      {extFailed && <p className="text-[13px] text-red-500 mt-3" role="alert">{t("setup.extension_failed")}</p>}

      {noApp && asked === "desktop" && (
        // SETUP_SIGNIN.3 — the page stays open; the same Open Kaption works after the install.
        <div className="mt-5 rounded-lg border border-neutral-800 bg-neutral-950 p-4" data-testid="setup-install">
          <p className="text-sm text-neutral-200 mb-3">{t("setup.install_body")}</p>
          <div className="flex gap-2">
            <a className={secondary} href={DOWNLOAD_MAC_URL} target="_blank" rel="noopener noreferrer" data-testid="setup-download-mac">{t("setup.download_mac")}</a>
            <a className={secondary} href={DOWNLOAD_WINDOWS_URL} target="_blank" rel="noopener noreferrer" data-testid="setup-download-windows">{t("setup.download_windows")}</a>
          </div>
          <a className="block text-xs text-neutral-500 hover:text-neutral-300 hover:underline mt-3" href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" data-testid="setup-chrome">
            {t("setup.chrome")}
          </a>
        </div>
      )}

      {started && (
        // SETUP_SIGNIN.4 — another computer: the setup code.
        <div className="mt-6 pt-5 border-t border-neutral-800" data-testid="setup-code-block">
          <p className="text-[13px] text-neutral-400 mb-2">{t("setup.other_computer")}</p>
          <CopyCode code={started.code} codeClassName="font-mono text-2xl tracking-[0.18em] text-neutral-50" testId="setup-code" />
        </div>
      )}

      <button type="button" className="block mx-auto mt-5 text-xs text-neutral-500 hover:text-neutral-300 hover:underline" data-testid="setup-have-code" onClick={() => setShowFallback(true)}>
        {t("setup.have_kaption_code")}
      </button>
    </div>
  );
}
