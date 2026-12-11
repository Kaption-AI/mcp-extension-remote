"use client";

/**
 * mcp-connection-permissions.RELAY.2-3, RELAY.8 — the consent page's permissions.
 *
 * - business / trial: an optional, collapsed "Permissions · Business" row (one click still connects) that opens to the
 *   level, which chats (everything except hidden, or only these Lists) and masking; defaults RULE.6.
 * - free (Free and Pro): "Hide chats from assistants" (Lists, the Privacy tab afterwards) and an "Advanced permissions"
 *   Business row with the 7-day trial offer, which never blocks Connect.
 * - unknown (the account isn't known yet: a pasted code or the phone route): the Business row, applied only if the
 *   number turns out to be on Business or its trial.
 */
import { useState } from "react";
import { useI18n } from "../LanguageProvider";

export type ConsentVariant = "business" | "trial" | "free" | "unknown";
export type ConsentLevel = "read" | "organize" | "full";

export interface ConsentChoice {
  permissions?: { level: ConsentLevel; masking: boolean; lists?: string[] };
  hideLists?: string[];
}

export interface ConsentListOption {
  id: string;
  name: string;
}

/** RELAY.3 — where "Try free for 7 days" and "See Business plans" go (a new tab; Connect never waits on it). */
export const BUSINESS_PLANS_URL = "https://kaptionai.com/pricing?plan=business";

const LEVELS: ConsentLevel[] = ["read", "organize", "full"];

/** The body fields the sign-in routes read (mcp-connection-permissions.RELAY.2-3). */
export function consentBody(variant: ConsentVariant, level: ConsentLevel, masking: boolean, only: boolean, lists: string[], hide: string[]): ConsentChoice {
  if (variant === "free") return hide.length ? { hideLists: hide } : {};
  return { permissions: { level, masking, ...(only && lists.length ? { lists } : {}) } };
}

export default function ConsentPermissions({
  variant,
  lists,
  trialDays,
  trialEnds,
  trialUsed,
  onChange,
}: {
  variant: ConsentVariant;
  lists: ConsentListOption[];
  trialDays: number | null;
  trialEnds: string | null;
  trialUsed: boolean;
  onChange: (choice: ConsentChoice) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<ConsentLevel>("organize");
  const [masking, setMasking] = useState(true);
  const [only, setOnly] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);

  const emit = (next: Partial<{ level: ConsentLevel; masking: boolean; only: boolean; picked: string[]; hidden: string[] }>) => {
    const v = { level, masking, only, picked, hidden, ...next };
    onChange(consentBody(variant, v.level, v.masking, v.only, v.picked, v.hidden));
  };
  const toggle = (ids: string[], id: string) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

  const badge = (
    <span className="inline-flex items-center rounded-full px-2 py-px text-[11.5px] font-semibold bg-yellow-500/15 text-yellow-300">
      {variant === "trial" && trialDays !== null ? t("perm.trial_badge", { days: trialDays }) : t("perm.business")}
    </span>
  );

  if (variant === "free") {
    return (
      <div className="mt-5 flex flex-col gap-3" data-testid="consent-permissions-free">
        <div>
          <p className="text-[13.5px] font-semibold text-neutral-50">{t("perm.hide_title")}</p>
          <p className="text-xs text-neutral-400 mt-1">{t("perm.hide_detail")}</p>
          {lists.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 mt-2" role="group" aria-label={t("perm.hide_title")}>
              {lists.map((list) => (
                <button
                  key={list.id}
                  type="button"
                  aria-pressed={hidden.includes(list.id)}
                  data-testid="consent-hide-list"
                  onClick={() => { const next = toggle(hidden, list.id); setHidden(next); emit({ hidden: next }); }}
                  className={`min-h-[32px] px-2.5 rounded-full border text-[12.5px] ${hidden.includes(list.id) ? "border-green-500 text-green-300" : "border-neutral-700 text-neutral-200"}`}
                >
                  {list.name}
                </button>
              ))}
            </div>
          ) : (
            <p className="text-xs text-neutral-500 mt-2">{t("perm.hide_later")}</p>
          )}
        </div>
        <div className="rounded-lg border border-neutral-800 bg-neutral-950 p-3" data-testid="consent-advanced">
          <p className="flex items-center gap-2 text-[13.5px] font-semibold text-neutral-50">{t("perm.advanced_title")} {badge}</p>
          <p className="text-xs text-neutral-400 mt-1">{t("perm.advanced_detail")}</p>
          <a
            href={BUSINESS_PLANS_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="consent-trial"
            className="inline-flex items-center mt-2 min-h-[32px] px-3 rounded-md bg-yellow-500/15 text-yellow-200 text-[13px] font-semibold hover:bg-yellow-500/25"
          >
            {trialUsed ? t("perm.see_plans") : t("perm.try_free")}
          </a>
        </div>
        <p className="text-xs text-neutral-500">{t("perm.same_access")}</p>
      </div>
    );
  }

  const summary = [
    t(`perm.level_${level}`),
    only && picked.length ? t("perm.summary_lists", { count: picked.length }) : t("perm.summary_all"),
    masking ? t("perm.summary_masked") : null,
  ].filter(Boolean).join(" · ");

  if (!open) {
    return (
      <div className="mt-5" data-testid="consent-permissions-collapsed">
        <button
          type="button"
          onClick={() => { setOpen(true); emit({}); }}
          className="flex items-center gap-2.5 w-full p-3 rounded-lg border border-neutral-700 bg-neutral-950 text-left text-neutral-50 hover:border-neutral-500"
          aria-expanded="false"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2" aria-hidden="true" className="flex-none"><path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z" /></svg>
          <span className="flex flex-col gap-0.5 flex-1 min-w-0">
            <span className="flex items-center gap-2 text-[13.5px] font-semibold">{t("perm.title")} {badge}</span>
            <span className="text-[12.5px] text-neutral-400">{summary}</span>
          </span>
          <span className="text-[13px] text-green-400">{t("perm.change")}</span>
        </button>
        {variant === "unknown" && <p className="text-xs text-neutral-500 mt-2">{t("perm.if_business")}</p>}
        {variant === "trial" && <p className="text-xs text-neutral-400 mt-2" data-testid="consent-trial-note">{trialEnds ? t("perm.trial_after", { date: trialEnds }) : t("perm.trial_after_nodate")}</p>}
      </div>
    );
  }

  return (
    <div className="mt-5" data-testid="consent-permissions-open">
      <div className="flex items-center gap-2">
        <span className="text-[14.5px] font-semibold text-neutral-50">{t("perm.set_title")}</span>
        {badge}
        <button type="button" onClick={() => setOpen(false)} className="ml-auto text-xs text-neutral-400 hover:text-neutral-200" aria-expanded="true">
          {t("perm.hide")}
        </button>
      </div>
      <p className="text-[12.5px] text-neutral-400 mt-1 mb-3">{t("perm.optional")}</p>
      <div className="flex flex-col gap-2" role="radiogroup" aria-label={t("perm.set_title")}>
        {LEVELS.map((id) => (
          <label key={id} className={`flex gap-2.5 p-2.5 rounded-lg border cursor-pointer ${level === id ? "border-green-500 bg-green-500/5" : "border-neutral-700"}`}>
            <input type="radio" name="consentLevel" checked={level === id} onChange={() => { setLevel(id); emit({ level: id }); }} className="mt-0.5 accent-green-500" />
            <span className="flex flex-col text-[13.5px] text-neutral-50">
              <b className="font-semibold">{id === "organize" ? t("perm.level_organize_recommended") : t(`perm.level_${id}`)}</b>
              <span className="text-xs text-neutral-400">{t(`perm.level_${id}_detail`)}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="block text-[13px] text-neutral-400 mt-4 mb-1.5">{t("perm.which_chats")}</p>
      <div className="flex flex-col gap-1.5 text-[13.5px] text-neutral-200">
        <label className="flex items-center gap-2.5 min-h-[32px]">
          <input type="radio" name="consentScope" checked={!only} onChange={() => { setOnly(false); emit({ only: false }); }} className="accent-green-500" />
          {t("perm.scope_all")}
        </label>
        {lists.length > 0 && (
          <>
            <label className="flex items-center gap-2.5 min-h-[32px]">
              <input type="radio" name="consentScope" checked={only} onChange={() => { setOnly(true); emit({ only: true }); }} className="accent-green-500" />
              {t("perm.scope_lists")}
            </label>
            {only && (
              <div className="flex flex-wrap gap-1.5 pl-6" role="group" aria-label={t("perm.scope_lists")}>
                {lists.map((list) => (
                  <button
                    key={list.id}
                    type="button"
                    aria-pressed={picked.includes(list.id)}
                    data-testid="consent-pick-list"
                    onClick={() => { const next = toggle(picked, list.id); setPicked(next); emit({ picked: next }); }}
                    className={`min-h-[32px] px-2.5 rounded-full border text-[12.5px] ${picked.includes(list.id) ? "border-green-500 text-green-300" : "border-neutral-700 text-neutral-200"}`}
                  >
                    {list.name}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
      <label className="flex items-center justify-between gap-3 mt-4 pt-3 border-t border-neutral-800 text-[13.5px] text-neutral-200 cursor-pointer">
        {t("perm.masking")}
        <input
          type="checkbox"
          role="switch"
          checked={masking}
          onChange={(e) => { setMasking(e.target.checked); emit({ masking: e.target.checked }); }}
          className="h-5 w-5 accent-green-500"
        />
      </label>
      {variant === "unknown" && <p className="text-xs text-neutral-500 mt-2">{t("perm.if_business")}</p>}
      {variant === "trial" && <p className="text-xs text-neutral-400 mt-2" data-testid="consent-trial-note">{trialEnds ? t("perm.trial_after", { date: trialEnds }) : t("perm.trial_after_nodate")}</p>}
    </div>
  );
}
