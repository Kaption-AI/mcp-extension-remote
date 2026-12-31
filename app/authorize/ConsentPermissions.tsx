"use client";

/**
 * mcp-connection-permissions.RELAY.2-3, RELAY.8 — the consent page's permissions.
 *
 * Kept short on purpose: one click connects with the recommended choice; "Change" is there for anyone who wants more.
 * - business / trial / unknown: one collapsed "Permissions · Business" (or "Trial · N days left") row with the summary
 *   and "Change". Opened: the level as a segmented control (one line for the selected level), which chats (everything
 *   except hidden, or only these Lists) and masking; defaults RULE.6. unknown applies only if the number turns out to
 *   be on Business or its trial.
 *   mcp-connection-permissions.V2.4-1 — with permissionsV2 (MCP_PERMISSIONS_V2), masking starts off, so the summary
 *   says "IDs hidden" only once the owner turns it on.
 * - free (Free and Pro): a "Hide chats from assistants" row whose "Choose" opens the Lists, and one "Advanced
 *   permissions · Business" row with the 7-day trial link, which never blocks Connect.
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

/** mcp-connection-permissions.RULE.6, V2.4-1 — the masking choice the page starts with: on, or off with v2. */
export function startingMasking(permissionsV2 = false): boolean {
  return !permissionsV2;
}

/** The body fields the sign-in routes read (mcp-connection-permissions.RELAY.2-3). */
export function consentBody(variant: ConsentVariant, level: ConsentLevel, masking: boolean, only: boolean, lists: string[], hide: string[]): ConsentChoice {
  if (variant === "free") return hide.length ? { hideLists: hide } : {};
  return { permissions: { level, masking, ...(only && lists.length ? { lists } : {}) } };
}

export default function ConsentPermissions({
  variant,
  lists,
  trialDays,
  trialUsed,
  permissionsV2 = false,
  directory = false,
  onChange,
}: {
  variant: ConsentVariant;
  lists: ConsentListOption[];
  trialDays: number | null;
  /** Kept for the page's props; the badge's days left says it on this screen. */
  trialEnds?: string | null;
  trialUsed: boolean;
  /** mcp-connection-permissions.V2.4-1 — MCP_PERMISSIONS_V2 on for the account; false: today's page, unchanged. */
  permissionsV2?: boolean;
  /** claude-directory.CONSENT.1 — connecting /mcp/claude-directory, which never sends from the user's number. */
  directory?: boolean;
  onChange: (choice: ConsentChoice) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<ConsentLevel>("organize");
  const [masking, setMasking] = useState(() => startingMasking(permissionsV2));
  const [only, setOnly] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);

  const emit = (next: Partial<{ level: ConsentLevel; masking: boolean; only: boolean; picked: string[]; hidden: string[] }>) => {
    const v = { level, masking, only, picked, hidden, ...next };
    onChange(consentBody(variant, v.level, v.masking, v.only, v.picked, v.hidden));
  };
  const toggle = (ids: string[], id: string) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

  const badge = (
    <span className="inline-flex items-center rounded-full px-2 py-px text-[11.5px] font-semibold whitespace-nowrap bg-yellow-500/15 text-yellow-800 dark:text-yellow-300">
      {variant === "trial" && trialDays !== null ? t("perm.trial_badge", { days: trialDays }) : t("perm.business")}
    </span>
  );
  const chip = (on: boolean) =>
    `min-h-[30px] px-2.5 rounded-full border text-[12.5px] ${on ? "border-green-500 text-green-300" : "border-neutral-700 text-neutral-200"}`;

  if (variant === "free") {
    return (
      <div className="mt-5 flex flex-col gap-2" data-testid="consent-permissions-free">
        <div className="rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-2.5">
          <div className="flex items-center gap-2">
            <span className="flex-1 min-w-0 text-[13.5px] font-semibold text-neutral-50">{t("perm.hide_title")}</span>
            {!open && (
              <button type="button" data-testid="consent-hide-choose" aria-expanded="false" onClick={() => setOpen(true)} className="text-[13px] text-green-400">
                {t("perm.choose")}
              </button>
            )}
          </div>
          {open && (lists.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 mt-2" role="group" aria-label={t("perm.hide_title")}>
              {lists.map((list) => (
                <button
                  key={list.id}
                  type="button"
                  aria-pressed={hidden.includes(list.id)}
                  data-testid="consent-hide-list"
                  onClick={() => { const next = toggle(hidden, list.id); setHidden(next); emit({ hidden: next }); }}
                  className={chip(hidden.includes(list.id))}
                >
                  {list.name}
                </button>
              ))}
            </div>
          ) : (
            <p className="text-xs text-neutral-500 mt-1.5">{t("perm.hide_later")}</p>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-wrap rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-2.5" data-testid="consent-advanced">
          <span className="flex items-center gap-2 flex-1 text-[13.5px] font-semibold text-neutral-50 whitespace-nowrap">{t("perm.advanced_title")} {badge}</span>
          <a href={BUSINESS_PLANS_URL} target="_blank" rel="noopener noreferrer" data-testid="consent-trial" className="text-[13px] text-green-400 whitespace-nowrap">
            {trialUsed ? t("perm.see_plans") : t("perm.try_free")}
          </a>
        </div>
      </div>
    );
  }

  const summary = [
    t(`perm.level_${level}`),
    only && picked.length ? t("perm.summary_lists", { count: picked.length }) : null,
    masking ? t("perm.summary_masked") : null,
  ].filter(Boolean).join(" · ");

  if (!open) {
    return (
      <div className="mt-5" data-testid="consent-permissions-collapsed">
        <button
          type="button"
          onClick={() => { setOpen(true); emit({}); }}
          className="flex items-center gap-2.5 w-full px-3 py-2.5 rounded-lg border border-neutral-800 bg-neutral-950 text-left text-neutral-50 hover:border-neutral-500"
          aria-expanded="false"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="flex-none text-green-400"><path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z" /></svg>
          <span className="flex flex-col gap-0.5 flex-1 min-w-0">
            <span className="flex items-center gap-2 text-[13.5px] font-semibold">{t("perm.title")} {badge}</span>
            <span className="text-[12.5px] text-neutral-400" data-testid="consent-summary">{summary}</span>
          </span>
          <span className="text-[13px] font-extrabold text-green-400 underline underline-offset-4">{t("perm.change")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="mt-5 rounded-lg border border-neutral-800 bg-neutral-950 p-3" data-testid="consent-permissions-open">
      <div className="flex items-center gap-2">
        <span className="text-[13.5px] font-semibold text-neutral-50">{t("perm.title")}</span>
        {badge}
        <button type="button" onClick={() => setOpen(false)} className="ml-auto text-xs text-neutral-400 hover:text-neutral-200" aria-expanded="true">
          {t("perm.hide")}
        </button>
      </div>
      <div className="grid grid-cols-3 gap-0.5 mt-3 p-0.5 rounded-lg bg-neutral-800" role="radiogroup" aria-label={t("perm.title")}>
        {LEVELS.map((id) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={level === id}
            data-testid="consent-level"
            onClick={() => { setLevel(id); emit({ level: id }); }}
            className={`min-h-[34px] px-1.5 rounded-md text-[12.5px] leading-tight ${level === id ? "bg-neutral-900 text-neutral-50 font-bold shadow-sm ring-1 ring-green-500" : "text-neutral-400 hover:text-neutral-200"}`}
          >
            {t(`perm.level_${id}`)}
          </button>
        ))}
      </div>
      <p className="text-xs text-neutral-400 mt-1.5">{t(directory && level === "full" ? "perm.level_full_detail_directory" : `perm.level_${level}_detail`)}</p>
      <p className="text-[13px] text-neutral-400 mt-3 mb-1">{t("perm.which_chats")}</p>
      <div className="flex flex-col text-[13.5px] text-neutral-200">
        <label className="flex items-center gap-2.5 min-h-[30px]">
          <input type="radio" name="consentScope" checked={!only} onChange={() => { setOnly(false); emit({ only: false }); }} className="accent-green-500" />
          {t("perm.scope_all")}
        </label>
        {lists.length > 0 && (
          <>
            <label className="flex items-center gap-2.5 min-h-[30px]">
              <input type="radio" name="consentScope" checked={only} onChange={() => { setOnly(true); emit({ only: true }); }} className="accent-green-500" />
              {t("perm.scope_lists")}
            </label>
            {only && (
              <div className="flex flex-wrap gap-1.5 pl-6 mt-1" role="group" aria-label={t("perm.scope_lists")}>
                {lists.map((list) => (
                  <button
                    key={list.id}
                    type="button"
                    aria-pressed={picked.includes(list.id)}
                    data-testid="consent-pick-list"
                    onClick={() => { const next = toggle(picked, list.id); setPicked(next); emit({ picked: next }); }}
                    className={chip(picked.includes(list.id))}
                  >
                    {list.name}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
      <label className="flex items-center justify-between gap-3 mt-3 pt-2.5 border-t border-neutral-800 text-[13.5px] text-neutral-200 cursor-pointer">
        {t("perm.masking")}
        <input
          type="checkbox"
          role="switch"
          checked={masking}
          onChange={(e) => { setMasking(e.target.checked); emit({ masking: e.target.checked }); }}
          className="h-5 w-5 flex-none accent-green-500"
        />
      </label>
    </div>
  );
}
