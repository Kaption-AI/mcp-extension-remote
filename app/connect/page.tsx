"use client";

/**
 * /connect — mcp.CONNECT_CODE.4: where Kaption's "Add to Claude / ChatGPT" lands. The code arrives in the URL
 * fragment (#c=…, never sent to a server by the browser), is remembered on this browser for Kaption's sign-in page,
 * and the page shows the one thing left to do: add the connector in the app. Nothing here signs anyone in.
 *
 * mcp-connect-flow.CLAUDE.1-3, CHATGPT.8 — with go=1 (made only by Kaption's MCP_CONNECT_FLOW_V2) the page was opened
 * on the click, before the code existed: it waits for the code to arrive in the fragment and remembers it. For Claude it
 * then replaces itself with claude.ai's Add custom connector filled in; for ChatGPT, which has no such form, it stays and
 * shows the address and ChatGPT's steps (ChatgptSteps). Without go=1 nothing changes.
 */
import { connectorAddress } from "@/src/connector-address";
import { useEffect, useState } from "react";
import { rich, useI18n } from "../LanguageProvider";
import { translateError } from "../i18n";
import { CHATGPT_PLUGINS_URL, CHATGPT_STEP_KEYS, GO_PASTE_AFTER_MS, GO_WAIT_MS, OPENER_MESSAGE, OPENER_ORIGIN, claudePrefillUrl, goApp, goDestination, goLeaves, goPlugin, pluginAsk, PLUGIN_SENT_KEY, type GoApp } from "@/src/connect-flow-v2";
import ChatgptSteps from "./ChatgptSteps";

const APPS = {
  claude: {
    name: "Claude",
    open: "https://claude.ai/settings/connectors",
    steps: ["connect.claude_step1", "connect.claude_step2", "connect.claude_step3"],
  },
  chatgpt: {
    name: "ChatGPT",
    open: CHATGPT_PLUGINS_URL,
    // mcp-connect-flow.CHATGPT.9 — the same three steps as the go=1 page.
    steps: CHATGPT_STEP_KEYS,
  },
} as const;

/** mcp-chatgpt-plugin.RELAY.5 — when this browser was last sent to the plugin (a time only). Storage can be blocked. */
function pluginSentAt(): string | null {
  try { return window.localStorage.getItem(PLUGIN_SENT_KEY); } catch { return null; }
}
function markPluginSent(): void {
  try { window.localStorage.setItem(PLUGIN_SENT_KEY, String(Date.now())); } catch {}
}

type AppId = keyof typeof APPS;
/** mcp.ANOTHER_APP.12 — "Connect another app": the same tab, with the address to paste into the app and no Open. */
type PageApp = AppId | "other";

export default function ConnectPage() {
  const { t } = useI18n();
  const [state, setState] = useState<"working" | "ready" | "failed">("working");
  const [masked, setMasked] = useState("");
  // A translation key and its values (or a server's message), so the text follows a language change.
  const [error, setError] = useState<{ key?: string; params?: Record<string, string>; text?: string }>({});
  const [copied, setCopied] = useState(false);
  const [appId, setAppId] = useState<PageApp>("claude");
  const [server, setServer] = useState("https://mcp.kaptionai.com/mcp");
  // mcp-connect-flow.CLAUDE.1 — go=1: waiting for the code, then on to the app.
  const [go, setGo] = useState<GoApp | null>(null);
  // mcp-chatgpt-plugin.RELAY.2 — the relay agreed to send this ChatGPT page to Kaption's plugin.
  const [plugin, setPlugin] = useState(false);
  // mcp-connect-flow.CLAUDE.7 — never a dead end: after a few seconds the waiting page also takes the code by hand.
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasted, setPasted] = useState("");

  useEffect(() => {
    const url = new URL(window.location.href);
    const going = goApp(url.search);
    if (going) {
      setGo(going);
      setAppId(going);
      return goFlow(going, url);
    }
    const requested = url.searchParams.get("app");
    if (requested === "chatgpt" || requested === "claude" || requested === "other") setAppId(requested);
    setServer(`${url.origin}/mcp`);
    const code = new URLSearchParams(url.hash.replace(/^#/, "")).get("c") ?? "";
    // The code leaves the address bar right away (history, screenshots, sharing the link).
    window.history.replaceState(null, "", url.pathname + url.search);
    if (!code) {
      setState("failed");
      setError(requested === "other"
        ? { key: "connect.other_no_code" }
        : { key: "connect.no_code", params: { app: APPS[requested === "chatgpt" ? "chatgpt" : "claude"].name } });
      return;
    }
    // mcp-chatgpt-plugin.RELAY.4 — the oldest ChatGPT links (no go=1) go to the plugin too.
    const ask = pluginAsk(url.search, pluginSentAt(), Date.now());
    void fetch("/connect/remember", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, ...(ask ? { app: "chatgpt", plugin: ask } : {}) }),
    })
      .then(async (res) => {
        const data = (await res.json()) as { masked?: string; plugin?: boolean; error?: string; errorKey?: string; errorParams?: Record<string, string> };
        if (res.ok && data.masked) {
          if (ask && data.plugin === true) {
            markPluginSent();
            // SAFETY.1 — chatgpt.com never gets a handle on Kaption's WhatsApp tab.
            try {
              window.opener = null;
            } catch {}
            window.location.replace(goDestination("chatgpt", url.origin, data.masked, true));
            return;
          }
          setMasked(data.masked);
          // mcp.CLOUD_RELAY.19 — one address per WhatsApp number, so a second number is a second connector.
          setServer(connectorAddress(url.origin, data.masked));
          setState("ready");
        } else {
          setError(data.errorKey ? { key: data.errorKey, params: data.errorParams } : data.error ? { text: data.error } : { key: "connect.expired" });
          setState("failed");
        }
      })
      .catch(() => {
        setError({ key: "connect.network_error" });
        setState("failed");
      });
  }, []);

  /**
   * mcp-connect-flow.CLAUDE.2-3, CHATGPT.8, 12, 13, KPI.2, CLAUDE.7, SAFETY.1-2 — tell Kaption's tab the page opened, wait for
   * #c=… (set by Kaption once its code is ready), remember it, drop the opener, then leave for Claude or stay for ChatGPT.
   */
  function goFlow(going: GoApp, start: URL): () => void {
    try {
      window.opener?.postMessage(OPENER_MESSAGE, OPENER_ORIGIN);
    } catch {}
    // The opener stays until the page leaves: dropping it now would also stop Kaption's tab from setting #c=… here
    // (a disowned window is no longer its opener's to navigate).
    // mcp-chatgpt-plugin.RELAY.4-5 — read once, on opening. A plugin=1 page counts as sent even before its code arrives:
    // "Set up manually" can replace it while it waits.
    const ask = pluginAsk(start.search, pluginSentAt(), Date.now());
    if (goPlugin(start.search)) markPluginSent();
    let done = false;
    const take = () => {
      if (done) return;
      setState("working");
      const now = new URL(window.location.href);
      const code = new URLSearchParams(now.hash.replace(/^#/, "")).get("c") ?? "";
      if (!code) return;
      done = true;
      window.history.replaceState(null, "", now.pathname + now.search);
      void fetch("/connect/remember", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // CHATGPT.12 — the app (an enum) lets the relay's remember line tell Claude's page from ChatGPT's.
        body: JSON.stringify({ code, v2: true, app: going, ...(ask ? { plugin: ask } : {}) }),
      })
        .then(async (res) => {
          const data = (await res.json()) as { masked?: string; plugin?: boolean; error?: string; errorKey?: string; errorParams?: Record<string, string> };
          if (res.ok && data.masked) {
            const address = connectorAddress(start.origin, data.masked);
            setMasked(data.masked);
            setServer(address);
            const viaPlugin = going === "chatgpt" && data.plugin === true;
            setPlugin(viaPlugin);
            if (viaPlugin) markPluginSent();
            setState("ready");
            // CHATGPT.1, 8 — Kaption copied it on the click; copying again here is a bonus where the browser allows it.
            if (going === "chatgpt" && !viaPlugin) {
              try {
                void navigator.clipboard?.writeText(address).catch(() => undefined);
              } catch {}
            }
            // SAFETY.1 — claude.ai / chatgpt.com never get a handle on Kaption's WhatsApp tab.
            try {
              window.opener = null;
            } catch {}
            // CLAUDE.3 leaves for claude.ai; CHATGPT.8 stays (state ready) and shows the steps.
            if (goLeaves(going, viaPlugin)) window.location.replace(goDestination(going, start.origin, data.masked, viaPlugin));
          } else {
            done = false;
            setPasteOpen(true);
            setError(data.errorKey ? { key: data.errorKey, params: data.errorParams } : data.error ? { text: data.error } : { key: "connect.expired" });
            setState("failed");
          }
        })
        .catch(() => {
          done = false;
          setPasteOpen(true);
          setError({ key: "connect.network_error" });
          setState("failed");
        });
    };
    take();
    window.addEventListener("hashchange", take);
    // CLAUDE.7 — the paste field shows after a few seconds; the timeout says why, and the field stays (a code pasted
    // or sent later still works).
    const pasteTimer = window.setTimeout(() => setPasteOpen(true), GO_PASTE_AFTER_MS);
    const timer = window.setTimeout(() => {
      if (done) return;
      setPasteOpen(true);
      setError({ key: "connect.go_timeout", params: { app: APPS[going].name } });
      setState("failed");
    }, GO_WAIT_MS);
    return () => {
      window.removeEventListener("hashchange", take);
      window.clearTimeout(pasteTimer);
      window.clearTimeout(timer);
    };
  }

  const other = appId === "other";
  const app = other ? null : APPS[appId];
  // mcp-connect-flow.CHATGPT.8 — ChatGPT's go=1 page, code remembered: it stays here with the steps.
  const chatgptSteps = go === "chatgpt" && state === "ready" && !plugin;
  const errorText = translateError(t, { errorKey: error.key, errorParams: error.params, error: error.text }, "connect.expired");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(server);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="flex items-center justify-center min-h-screen p-5">
      <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-8 max-w-[440px] w-full" data-testid="connect-page">
        <h1 className="text-xl mb-2 text-neutral-50">
          {chatgptSteps ? t("connect.chatgpt_title") : app ? t("connect.title", { app: app.name }) : t("connect.other_title")}
        </h1>
        {state === "working" && (
          <p className="text-sm text-neutral-400" data-testid={go ? "connect-go-working" : undefined}>
            {/* mcp-connect-flow.CHATGPT.13 — ChatGPT's page stays, so its wait never says ChatGPT opens by itself. */}
            {go === "chatgpt" ? t("connect.chatgpt_working") : go ? t("connect.go_working", { app: APPS[go].name }) : t("connect.working")}
          </p>
        )}
        {go && state === "ready" && goLeaves(go, plugin) && (
          <p className="text-sm text-neutral-400" data-testid="connect-go-opening">{t("connect.go_opening", { app: APPS[go].name })}</p>
        )}
        {state === "failed" && <p className="text-sm text-red-400" role="alert">{errorText}</p>}
        {chatgptSteps && <ChatgptSteps address={server} openUrl={goDestination("chatgpt", new URL(server).origin, masked)} />}
        {go && pasteOpen && state !== "ready" && (
          <form
            className="mt-5"
            data-testid="connect-go-paste"
            onSubmit={(e) => {
              e.preventDefault();
              const code = pasted.trim();
              // The same path as Kaption's own hand-off: the fragment, picked up by the hashchange listener.
              if (code) window.location.hash = `c=${encodeURIComponent(code)}`;
            }}
          >
            <label htmlFor="goCode" className="block text-[13px] text-neutral-400 mb-1.5">
              {t("signin.paste_hint_v2", { app: APPS[go].name })}
            </label>
            <div className="flex gap-2">
              <input
                id="goCode"
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder="ABCD-2345"
                autoComplete="one-time-code"
                autoCapitalize="characters"
                spellCheck={false}
                className="flex-1 min-w-0 px-3.5 py-2.5 rounded-lg border border-neutral-700 bg-neutral-950 text-neutral-50 text-base tracking-[0.12em] font-mono outline-none focus:border-green-500"
              />
              <button type="submit" className="px-4 rounded-lg bg-green-500 text-neutral-950 text-sm font-semibold hover:bg-green-600">
                {t("signin.continue")}
              </button>
            </div>
          </form>
        )}
        {state === "ready" && !go && (
          <>
            <p className="text-sm text-neutral-400 mb-5 leading-relaxed">
              {rich(t("connect.ready"), { masked: <span className="text-neutral-50 font-medium">{masked}</span> })}
            </p>
            <label htmlFor="serverUrl" className="block text-[13px] text-neutral-400 mb-1.5">
              {t(other ? "connect.other_paste" : "connect.address_label")}
            </label>
            <div className="flex gap-2">
              <input
                id="serverUrl"
                readOnly
                value={server}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 min-w-0 px-3.5 py-2.5 rounded-lg border border-neutral-700 bg-neutral-950 text-neutral-50 text-sm font-mono outline-none"
              />
              <button
                type="button"
                onClick={() => { void copy(); }}
                className="px-4 rounded-lg bg-neutral-800 text-neutral-50 text-sm font-semibold hover:bg-neutral-700"
              >
                {copied ? t("connect.copied") : t("connect.copy")}
              </button>
            </div>
            <ol className="mt-5 flex flex-col gap-2 text-sm text-neutral-300 list-decimal pl-5">
              {(app ? app.steps : ["connect.other_step1", "connect.other_step2"]).map((step) => <li key={step}>{t(step)}</li>)}
            </ol>
            {app ? (
              <>
                <a
                  // mcp-connect-flow.CLAUDE.8 — Claude opens Add custom connector already filled in (name + this number's address).
                  href={appId === "claude" ? claudePrefillUrl(server) : app.open}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => { void copy(); }}
                  className="block text-center w-full py-3 rounded-lg bg-green-500 text-neutral-950 font-semibold text-sm mt-6 hover:bg-green-600"
                >
                  {t("connect.open", { app: app.name })}
                </a>
                <p className="text-xs text-neutral-500 mt-3">
                  {t("connect.footnote", { app: app.name })}
                </p>
              </>
            ) : (
              <p className="text-xs text-neutral-500 mt-5" data-testid="connect-other-footnote">{t("connect.other_footnote")}</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
