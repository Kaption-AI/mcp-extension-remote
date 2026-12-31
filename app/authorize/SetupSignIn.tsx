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
  EXTRA_EXTENSION_ID_KEY,
  INSTALL_FLAG_KEY,
  INSTALL_RELOADS_MAX,
  KAPTION_EXTENSION_IDS,
  NO_APP_AFTER_MS,
  POLL_MS,
  SETUP_PING,
  SETUP_SHOW,
  SHOW_WAIT_MS,
  claimLink,
  installLink,
  primaryInstall,
  type InstallTarget,
} from "@/src/setup-id-links";

/** SETUP_SIGNIN.11 — the install-and-return memory for this tab (how many reloads so far). */
function readInstallFlag(): number {
  try { return Number(window.sessionStorage.getItem(INSTALL_FLAG_KEY) || "0") || 0; } catch { return 0; }
}
function writeInstallFlag(value: number | null): void {
  try {
    if (value === null) window.sessionStorage.removeItem(INSTALL_FLAG_KEY);
    else window.sessionStorage.setItem(INSTALL_FLAG_KEY, String(value));
  } catch { /* storage blocked: the person presses the button themselves */ }
}

/**
 * mcp-connect-flow.SETUP_KPI.6 — tell the relay about a click (it forwards to GA4 when that is on). Fire-and-forget:
 * sendBeacon survives the page navigating away, and any failure (no sendBeacon, blocked, offline) is ignored so the
 * button still does what it does.
 */
function beacon(attempt: string | undefined, name: string, store?: InstallTarget): void {
  if (!attempt) return;
  try {
    if (typeof navigator.sendBeacon !== "function") return;
    navigator.sendBeacon("/authorize/setup/event", new Blob([JSON.stringify({ name, attempt, store })], { type: "application/json" }));
  } catch { /* analytics only */ }
}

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
  setupRef = null,
  cold = false,
  fallback,
}: {
  setupId: string;
  oauthReqInfo: string;
  /** SETUP_ID.8 — the website's install click id, for the install links. */
  setupRef?: string | null;
  /** mcp-chatgpt-plugin.COLD.6 — the ID lasts for this opening only: when it stops working, reloading makes a new one. */
  cold?: boolean;
  /** SETUP_SIGNIN.5 — today's Kaption code field. */
  fallback: React.ReactNode;
}) {
  const { t, lang } = useI18n();
  const [phase, setPhase] = useState<Phase>("starting");
  const [started, setStarted] = useState<Started | null>(null);
  const [extension, setExtension] = useState<string | null>(null);
  const [asked, setAsked] = useState<"desktop" | "extension" | null>(null);
  const [noApp, setNoApp] = useState(false);
  const [extFailed, setExtFailed] = useState(false);
  const [showFallback, setShowFallback] = useState(false);
  // SETUP_SIGNIN.9 — whether the extension check finished (so a page with Kaption doesn't flash Install first).
  const [looked, setLooked] = useState(false);
  const [lead, setLead] = useState<InstallTarget>("chrome");
  const [showOtherInstalls, setShowOtherInstalls] = useState(false);
  const blurred = useRef(false);
  const autoAsked = useRef(false);

  useEffect(() => { setLead(primaryInstall(navigator.userAgent)); }, []);

  // SETUP_SIGNIN.7 — one attempt for this opening.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/authorize/setup/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // SETUP_KPI.5 — the click id and language go with the attempt, for the funnel's GA4 events.
          body: JSON.stringify({ setup: setupId, oauthReqInfo, ref: setupRef, lang }),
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
    void findExtension().then((id) => { if (alive) { setExtension(id); setLooked(true); } });
    return () => { alive = false; };
  }, [setupId, oauthReqInfo]);

  // SETUP_SIGNIN.11 — back on this tab after pressing an install button: a browser only lets a page talk to an
  // extension installed before the page loaded, so look again and, if it still can't be reached, reload (a new
  // attempt for the same setup ID) at most INSTALL_RELOADS_MAX times.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const reloads = readInstallFlag();
      if (!reloads || extension) return;
      void findExtension().then((id) => {
        if (id) { setExtension(id); return; }
        if (reloads <= INSTALL_RELOADS_MAX) {
          writeInstallFlag(reloads + 1);
          window.location.reload();
        }
      });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [extension]);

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
    beacon(started.attempt, "mcp_setup_open_kaption");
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

  // SETUP_SIGNIN.11 — Kaption just installed from this page (reloaded to reach it): continue without another click;
  // the person still approves in WhatsApp Web.
  useEffect(() => {
    if (!extension || !started || autoAsked.current || !readInstallFlag()) return;
    autoAsked.current = true;
    writeInstallFlag(null);
    void askExtension();
  }, [extension, started, askExtension]);

  // SETUP_SIGNIN.11 — an install button: remember it in this tab so coming back finds the new extension.
  // SETUP_KPI.6 — and record which one (the link opens whatever happens to the beacon).
  const onInstallClick = useCallback((target: InstallTarget) => {
    beacon(started?.attempt, "mcp_setup_install_click", target);
    if (!readInstallFlag()) writeInstallFlag(1);
  }, [started]);
  const installLabel = (target: InstallTarget) =>
    t(target === "chrome" ? "setup.install_chrome" : target === "edge" ? "setup.install_edge" : target === "mac" ? "setup.download_mac" : "setup.download_windows");
  const others = (["chrome", "edge", "mac", "windows"] as InstallTarget[]).filter((target) => target !== lead);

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
        <p className="text-sm text-neutral-400 mb-6 leading-relaxed">{t(phase === "expired" && !cold ? "setup.expired_body" : "setup.error_body")}</p>
        <button type="button" className="text-sm text-green-400 hover:underline" onClick={() => setShowFallback(true)}>
          {t("setup.have_kaption_code")}
        </button>
      </div>
    );
  }

  const waiting = asked && phase === "ready" && (
    <p className="text-sm text-neutral-300 mt-4 flex items-center gap-2" role="status" data-testid="setup-waiting">
      <span className="inline-block w-3 h-3 rounded-full border-2 border-green-500 border-t-transparent animate-spin" aria-hidden="true" />
      {t(asked === "extension" ? "setup.waiting_extension" : "setup.waiting_app")}
    </p>
  );

  // SETUP_SIGNIN.9 — the install links, the browser's own first (as a link, so no popup blocker and no new tab logic).
  const installBlock = (
    <section className="flex flex-col gap-2.5" data-testid="setup-install">
      <h2 className="text-sm font-semibold text-neutral-100">{t("setup.install_heading")}</h2>
      <a className={`${primary} text-center block`} href={installLink(lead, lang, setupRef)} target="_blank" rel="noopener noreferrer" data-testid={`setup-install-${lead}`} onClick={() => onInstallClick(lead)}>
        {installLabel(lead)}
      </a>
      <div className="grid grid-cols-3 gap-2">
        {others.map((target) => (
          <a key={target} className={`${secondary} text-xs px-2`} href={installLink(target, lang, setupRef)} target="_blank" rel="noopener noreferrer" data-testid={`setup-install-${target}`} onClick={() => onInstallClick(target)}>
            {installLabel(target)}
          </a>
        ))}
      </div>
      <p className="text-xs text-neutral-400 leading-relaxed" data-testid="setup-install-after">{t("setup.install_after")}</p>
    </section>
  );

  return (
    <div className={card} data-testid="setup-signin">
      <h1 className="text-xl mb-2 text-neutral-50">{t("setup.v2_title", { app })}</h1>
      <p className="text-sm text-neutral-400 mb-6 leading-relaxed">
        {phase === "done" ? t("setup.done", { app }) : t("setup.v2_body", { app })}
      </p>
      {started?.maskedOwner && <p className="text-xs text-neutral-500 -mt-4 mb-5" data-testid="setup-owner">{t("setup.owner", { masked: started.maskedOwner })}</p>}

      {extension ? (
        // SETUP_SIGNIN.9 — Kaption answered in this browser: approving comes first, installing elsewhere stays one click away.
        <>
          <p className="text-xs text-green-400 mb-3" data-testid="setup-detected">{t("setup.detected")}</p>
          <div className="flex flex-col gap-2.5">
            <button type="button" className={primary} disabled={!started} data-testid="setup-open-extension" onClick={() => { beacon(started?.attempt, "mcp_setup_approve_web_click"); void askExtension(); }}>
              {t("setup.open_whatsapp_web")}
            </button>
            <button type="button" className={secondary} disabled={!started} data-testid="setup-open-app" onClick={openApp}>
              {t("setup.open_app")}
            </button>
          </div>
          {waiting}
          {extFailed && <p className="text-[13px] text-red-500 mt-3" role="alert">{t("setup.extension_failed")}</p>}
          <button type="button" className="block mx-auto mt-4 text-xs text-neutral-500 hover:text-neutral-300 hover:underline" data-testid="setup-other-installs" onClick={() => setShowOtherInstalls((v) => !v)}>
            {t("setup.other_options")}
          </button>
          {showOtherInstalls && <div className="mt-3">{installBlock}</div>}
        </>
      ) : (
        // SETUP_SIGNIN.9 — assume the visitor doesn't have Kaption yet: Install first, then "Already have Kaption?".
        <>
          {installBlock}
          {looked && readInstallFlag() > 0 && (
            <p className="text-xs text-neutral-300 mt-3" role="status" data-testid="setup-waiting-install">{t("setup.waiting_install")}</p>
          )}
          <section className="mt-6 pt-5 border-t border-neutral-800 flex flex-col gap-2.5" data-testid="setup-have">
            <h2 className="text-sm font-semibold text-neutral-100">{t("setup.have_heading")}</h2>
            <p className="text-xs text-neutral-400">{t("setup.have_body")}</p>
            <button type="button" className={secondary} disabled={!started} data-testid="setup-open-app" onClick={openApp}>
              {t("setup.open_app")}
            </button>
          </section>
          {waiting}
          {noApp && asked === "desktop" && (
            // SETUP_SIGNIN.3 — Open Kaption did nothing: the app isn't there; the install links above stay.
            <p className="text-[13px] text-neutral-300 mt-3" role="status" data-testid="setup-no-app">{t("setup.install_body")}</p>
          )}
        </>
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
