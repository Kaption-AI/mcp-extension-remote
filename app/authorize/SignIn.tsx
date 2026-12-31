"use client";

/**
 * mcp.CONNECT_CODE.4-5 — the sign-in page Claude or ChatGPT opens. First, the Kaption code: already there when this
 * browser came from Kaption's Add to Claude (the /connect page remembered it; only the masked phone shows), otherwise
 * pasted from Kaption. "Use my phone number instead" is today's phone + WhatsApp code form, unchanged.
 *
 * mcp-connect-flow.SIGNIN.1-4 (v2) — a remembered code shows Connect and no phone link; without one, one Kaption code
 * field pointing to Kaption's waiting screen with Continue, and the phone route as a small "Use my number instead".
 */
import { useState } from "react";
import AnotherAppWarning from "./AnotherAppWarning";
import Destination from "./Destination";
import PhoneForm from "./PhoneForm";
import {
  DEFAULT_CONNECTION_LIFETIME,
  LIFETIME_CHOICES,
  parseConnectionLifetime,
  type ConnectionLifetime,
} from "@/src/connection-lifetime-options";
import { rich, useI18n } from "../LanguageProvider";
import { translateError } from "../i18n";
import { pasteHintKey } from "@/src/connect-flow-v2";
import ConsentPermissions, { consentBody, startingMasking, type ConsentChoice, type ConsentListOption, type ConsentVariant } from "./ConsentPermissions";

/** mcp-connection-permissions.RELAY.2-3, RELAY.8 — the consent page's permissions for a known account. */
export interface ConsentProps {
  variant: Exclude<ConsentVariant, "unknown">;
  lists: ConsentListOption[];
  trialDays: number | null;
  trialEnds: string | null;
  trialUsed: boolean;
  /** mcp-connection-permissions.V2.4-1 — MCP_PERMISSIONS_V2 on for the account: masking starts off. */
  permissionsV2?: boolean;
  /** claude-directory.CONSENT.1 */
  directory?: boolean;
}

export default function SignIn({
  oauthReqInfo,
  loginHint = "",
  rememberedFor,
  appName,
  destination,
  unknownHost = null,
  v2 = false,
  consent = null,
}: {
  oauthReqInfo: string;
  loginHint?: string;
  rememberedFor: string | null;
  appName: string | null;
  destination: string | null;
  /** mcp.ANOTHER_APP.5 — the redirect's host when Kaption doesn't know the app; null for known apps (unchanged). */
  unknownHost?: string | null;
  /** mcp-connect-flow.FLAG.3 — the v2 screens (SIGNIN.1-4); false: today's page, unchanged. */
  v2?: boolean;
  /** mcp-connection-permissions.RELAY.2-3 — null: no permissions on this page (today's page). */
  consent?: ConsentProps | null;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"code" | "phone">(loginHint ? "phone" : "code");
  const [useRemembered, setUseRemembered] = useState(!!rememberedFor);
  const [code, setCode] = useState("");
  const [lifetime, setLifetime] = useState<ConnectionLifetime>(DEFAULT_CONNECTION_LIFETIME);
  const [error, setError] = useState<{ error?: string; errorKey?: string; errorParams?: Record<string, string> } | null>(null);
  const [loading, setLoading] = useState(false);
  // mcp.ANOTHER_APP.5 — "I know and trust this site", shared by the code and the phone forms.
  const [trusted, setTrusted] = useState(false);
  // mcp-connection-permissions.RULE.6 — Business starts at the recommended choice even when the row stays collapsed;
  // V2.4-1 — with v2, masking starts off.
  const [choice, setChoice] = useState<ConsentChoice>(() =>
    consent ? consentBody(consent.variant, "organize", startingMasking(consent.permissionsV2), false, [], []) : {},
  );
  const showConsent = !!consent && useRemembered && !!rememberedFor;
  const allowLabel = showConsent && consent!.variant !== "free";
  const app = appName || t("signin.this_app");
  const blocked = !!unknownHost && !trusted;

  if (mode === "phone" || !oauthReqInfo) {
    return (
      <div className="flex flex-col items-center gap-3 w-full max-w-[400px]">
        <PhoneForm
          oauthReqInfo={oauthReqInfo}
          loginHint={loginHint}
          appName={appName}
          destination={destination}
          unknownHost={unknownHost}
          trusted={trusted}
          onTrustedChange={setTrusted}
        />
        {oauthReqInfo && (
          <button type="button" onClick={() => setMode("code")} className="text-sm text-green-400 hover:underline">
            {t("signin.use_code")}
          </button>
        )}
      </div>
    );
  }

  const selectedChoice = LIFETIME_CHOICES.find((choice) => choice.id === lifetime) ?? LIFETIME_CHOICES[0];

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/authorize/connect-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          oauthReqInfo,
          connectionLifetime: lifetime,
          ...(unknownHost ? { trustedSite: trusted } : {}),
          ...(useRemembered ? { remembered: true } : { code }),
          ...(showConsent ? choice : {}),
        }),
      });
      const data = (await res.json()) as {
        redirectTo?: string;
        error?: string;
        errorKey?: string;
        errorParams?: Record<string, string>;
        forget?: boolean;
      };
      if (res.ok && data.redirectTo) {
        window.location.assign(data.redirectTo);
        return;
      }
      if (data.forget) setUseRemembered(false);
      setError((data.error || data.errorKey) ? data : { errorKey: "signin.connect_failed" });
    } catch {
      setError({ errorKey: "common.network_error" });
    }
    setLoading(false);
  }

  return (
    <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-8 max-w-[400px] w-full">
      <h1 className="text-xl mb-2 text-neutral-50">{t("signin.title", { app })}</h1>
      <Destination destination={destination} />
      {unknownHost && <AnotherAppWarning host={unknownHost} trusted={trusted} onTrustedChange={setTrusted} />}
      {useRemembered && rememberedFor ? (
        <p className="text-sm text-neutral-400 mb-6 leading-relaxed" data-testid="connect-remembered">
          {rich(t("signin.remembered", { app }), {
            masked: <span className="text-neutral-50 font-medium">{rememberedFor}</span>,
          })}{" "}
          <button type="button" className="text-green-400 hover:underline" onClick={() => setUseRemembered(false)}>
            {t("signin.not_you")}
          </button>
        </p>
      ) : (
        <p className="text-sm text-neutral-400 mb-6 leading-relaxed" data-testid="signin-paste-hint">
          {t(pasteHintKey(v2, !!unknownHost, appName), { app })}
        </p>
      )}

      <form onSubmit={connect}>
        {!(useRemembered && rememberedFor) && (
          <>
            <label htmlFor="connectCode" className="block text-[13px] text-neutral-400 mb-1.5">
              {t("signin.code_label")}
            </label>
            <input
              id="connectCode"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="ABCD-2345"
              required
              autoFocus
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              className="w-full px-3.5 py-2.5 rounded-lg border border-neutral-700 bg-neutral-950 text-neutral-50 text-base tracking-[0.12em] font-mono outline-none focus:border-green-500"
            />
          </>
        )}

        {unknownHost ? (
          // mcp.ANOTHER_APP.8 — an unknown website always disconnects after 90 days without use: no choice to make.
          <p className="text-xs text-neutral-400 mt-5" data-testid="another-app-lifetime">{t("lifetime.inactive-90d.detail")}</p>
        ) : (
          <>
            <label htmlFor="connectionLifetime" className="block text-[13px] text-neutral-400 mt-5 mb-1.5">
              {t("lifetime.label")}
            </label>
            <select
              id="connectionLifetime"
              value={lifetime}
              onChange={(e) => setLifetime(parseConnectionLifetime(e.target.value))}
              aria-describedby="connectionLifetimeDetail"
              style={{ colorScheme: "dark" }}
              className="w-full px-3.5 py-2.5 rounded-lg border border-neutral-700 bg-neutral-950 text-neutral-50 text-sm outline-none cursor-pointer focus:border-green-500"
            >
              {LIFETIME_CHOICES.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.id === DEFAULT_CONNECTION_LIFETIME
                    ? t("lifetime.recommended", { title: t(`lifetime.${choice.id}.title`) })
                    : t(`lifetime.${choice.id}.title`)}
                </option>
              ))}
            </select>
            <p id="connectionLifetimeDetail" className="text-xs text-neutral-400 mt-2">{t(`lifetime.${selectedChoice.id}.detail`)}</p>
          </>
        )}

        {showConsent && (
          <ConsentPermissions
            variant={consent!.variant}
            lists={consent!.lists}
            trialDays={consent!.trialDays}
            trialEnds={consent!.trialEnds}
            trialUsed={consent!.trialUsed}
            permissionsV2={consent!.permissionsV2 === true}
            directory={consent!.directory === true}
            onChange={setChoice}
          />
        )}

        {error && (
          <p className="text-red-500 text-[13px] mt-3" role="alert">
            {translateError(t, error, "signin.connect_failed")}
          </p>
        )}

        <button
          type="submit"
          disabled={loading || blocked}
          data-testid="signin-connect"
          className={`w-full py-3 rounded-lg border-none bg-green-500 text-neutral-950 font-semibold text-sm cursor-pointer mt-5 hover:bg-green-600 disabled:opacity-50 ${blocked ? "disabled:cursor-not-allowed" : "disabled:cursor-wait"}`}
        >
          {loading
            ? t("signin.connecting")
            : allowLabel
              ? t("perm.allow")
              : v2 && !(useRemembered && rememberedFor)
                ? t("signin.continue")
                : t("signin.connect")}
        </button>
      </form>

      {!v2 ? (
        <button
          type="button"
          onClick={() => setMode("phone")}
          className="block mx-auto mt-4 text-sm text-neutral-400 hover:text-neutral-200 hover:underline"
        >
          {t("signin.use_phone")}
        </button>
      ) : !(useRemembered && rememberedFor) && (
        // mcp-connect-flow.SIGNIN.1, SIGNIN.3 — no phone link next to a remembered code; a small one under the field.
        <button
          type="button"
          data-testid="signin-use-number"
          onClick={() => setMode("phone")}
          className="block mx-auto mt-4 text-xs text-neutral-500 hover:text-neutral-300 hover:underline"
        >
          {t("signin.use_number")}
        </button>
      )}
    </div>
  );
}
