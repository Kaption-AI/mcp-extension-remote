import { Suspense } from "react";
import { cookies, headers } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import SignIn from "./SignIn";
import { CONNECT_COOKIE, connectDeps, maskPhone, peekConnectCode, redirectDestination } from "@/src/connect-code";
import { hmacVerify } from "@/src/otp";
import type { Env } from "@/src/types";
import { unknownSiteHost } from "@/src/another-app";
import { getServerT } from "../i18n-server";
import { CONNECT_V2_COOKIE, signInV2 } from "@/src/connect-flow-v2";
import SetupSignIn from "./SetupSignIn";
import { CHATGPT_SETUP_PREVIEW_COOKIE, PLAIN_ADDRESS_PARAM, coldSetupId } from "@/src/chatgpt-plugin";
import { setupScreenFor } from "@/src/setup-signin";
import { normalizeSetupRef } from "@/src/setup-id";
import { deriveAccountRef } from "@/src/otp";
import { consentLists, consentPlan, consentVariant, permissionFeaturesFor, trialDaysLeft } from "@/src/consent-permissions";
import type { ConsentProps } from "./SignIn";

/**
 * mcp-connection-permissions.RELAY.2-3, RELAY.8 — the consent page's permissions for a known account (a remembered
 * Kaption code): only while its extension has the feature on and its plan is known. Null otherwise (today's page).
 * mcp-connection-permissions.V2.4-1 — permissionsV2 only when its extension also reported features.permissions_v2.
 */
async function consentFor(env: Env, phone: string, lang: string): Promise<ConsentProps | null> {
  const accountRef = await deriveAccountRef(phone, env.PHONE_REF_SECRET);
  if (!accountRef) return null;
  const features = await permissionFeaturesFor(env, accountRef);
  if (!features.on) return null;
  const plan = await consentPlan(env, phone);
  const variant = consentVariant(plan);
  if (variant === "unknown") return null;
  const lists = await consentLists(env, accountRef);
  let trialEnds: string | null = null;
  if (variant === "trial" && plan.trialUntil !== null) {
    try {
      trialEnds = new Date(plan.trialUntil).toLocaleDateString(lang, { day: "numeric", month: "short" });
    } catch {
      trialEnds = null;
    }
  }
  return { variant, lists, trialDays: trialDaysLeft(plan), trialEnds, trialUsed: plan.trialUsed, ...(features.v2 ? { permissionsV2: true } : {}) };
}

/**
 * mcp.CONNECT_CODE.5 — the app asking to connect, by the name it registered with (Claude, ChatGPT…), and where signing
 * in sends the person back. Anyone can register an app under any name, so the destination is what tells them apart.
 */
async function clientInfo(
  env: Env,
  oauthReqInfo: string,
): Promise<{ name: string | null; destination: string | null; unknownHost: string | null }> {
  try {
    const payload = await hmacVerify(oauthReqInfo, env.INTERNAL_API_KEY);
    if (!payload) return { name: null, destination: null, unknownHost: null };
    const request = JSON.parse(atob(payload)) as { clientId?: string; redirectUri?: string };
    const destination = redirectDestination(request.redirectUri);
    // mcp.ANOTHER_APP.5 — an app Kaption doesn't know goes by its real host, never by the name it chose.
    const unknownHost = unknownSiteHost(request.redirectUri);
    if (unknownHost) return { name: unknownHost, destination, unknownHost };
    if (!request.clientId) return { name: null, destination, unknownHost: null };
    const client = await env.OAUTH_PROVIDER.lookupClient(request.clientId);
    const name = client?.clientName?.trim();
    return { name: name ? name.slice(0, 60) : null, destination, unknownHost: null };
  } catch {
    return { name: null, destination: null, unknownHost: null };
  }
}

export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const oauthReqInfo =
    typeof params._oauthReqInfo === "string" ? params._oauthReqInfo : "";
  const loginHint =
    typeof params._loginHint === "string" ? params._loginHint : "";
  // mcp.CONNECT_CODE.8 — ?lang=, the kaption_lang cookie /connect set, or Accept-Language.
  const { t, lang } = await getServerT(params.lang);

  // mcp.CONNECT_CODE.4 — a code the /connect page remembered on this browser: only its masked phone reaches the page;
  // the code itself stays in the HttpOnly cookie and is spent server-side.
  let rememberedFor: string | null = null;
  let consent: ConsentProps | null = null;
  let appName: string | null = null;
  let destination: string | null = null;
  let unknownHost: string | null = null;
  // mcp-connect-flow.FLAG.3 — the v2 sign-in (SIGNIN.1-4): MCP_CONNECT_SIGNIN_V2 = "on", or a browser that came
  // through Kaption's new flow. Otherwise today's page.
  const jar = await cookies();
  let v2 = signInV2(undefined, jar.get(CONNECT_V2_COOKIE)?.value);
  // mcp-connect-flow.SETUP_SIGNIN.1 — a /mcp?setup=<ID> address (the relay set _setup from the signed ID it read).
  let setupId: string | null = null;
  // mcp-chatgpt-plugin.COLD.1 — the setup ID was made for this opening: reloading the page starts again.
  let cold = false;
  try {
    const { env } = getCloudflareContext() as unknown as { env: Env };
    v2 = signInV2(env.MCP_CONNECT_SIGNIN_V2, jar.get(CONNECT_V2_COOKIE)?.value);
    if (oauthReqInfo && typeof params._setup === "string") setupId = await setupScreenFor(env, params._setup);
    const remembered = jar.get(CONNECT_COOKIE)?.value;
    if (remembered) {
      const phone = await peekConnectCode(connectDeps(env), remembered);
      rememberedFor = phone ? maskPhone(phone) : null;
      if (phone && oauthReqInfo) consent = await consentFor(env, phone, lang).catch(() => null);
      // claude-directory.CONSENT.1 — only the relay sets _directory.
      if (consent && params._directory === "1") consent = { ...consent, directory: true };
    }
    if (oauthReqInfo) ({ name: appName, destination, unknownHost } = await clientInfo(env, oauthReqInfo));
    if (!setupId && oauthReqInfo && !unknownHost) {
      setupId = await coldSetupId(env, {
        destination,
        plain: params[PLAIN_ADDRESS_PARAM] === "1",
        remembered: rememberedFor !== null,
        previewCookie: jar.get(CHATGPT_SETUP_PREVIEW_COOKIE)?.value,
        ip: (await headers()).get("cf-connecting-ip") || "unknown",
      }).catch(() => null);
      cold = setupId !== null;
    }
  } catch {
    rememberedFor = null;
  }

  return (
    <div className="flex items-center justify-center min-h-screen p-5">
      <Suspense
        fallback={
          <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-8 max-w-[400px] w-full">
            <p className="text-neutral-400">{t("common.loading")}</p>
          </div>
        }
      >
        {setupId && !unknownHost ? (
          <SetupSignIn
            setupId={setupId}
            cold={cold}
            oauthReqInfo={oauthReqInfo}
            setupRef={typeof params._ref === "string" ? normalizeSetupRef(params._ref) : null}
            fallback={<SignIn oauthReqInfo={oauthReqInfo} loginHint={loginHint} rememberedFor={rememberedFor} appName={appName} destination={destination} unknownHost={unknownHost} v2={v2} consent={consent} />}
          />
        ) : (
          <SignIn oauthReqInfo={oauthReqInfo} loginHint={loginHint} rememberedFor={rememberedFor} appName={appName} destination={destination} unknownHost={unknownHost} v2={v2} consent={consent} />
        )}
      </Suspense>
    </div>
  );
}
