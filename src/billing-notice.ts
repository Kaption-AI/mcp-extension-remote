/**
 * mcp-billing-notice (Kaption-AI monorepo: features/mcp/mcp-billing-notice.feature.yaml, owner 2026-12-05 after conv
 * 2727) — how a plan or billing refusal reaches the user. Before, the relay answered a tool error ("Error: ..." with
 * isError), and ChatGPT showed the user its own generic «link_id must identify an eligible linked account» instead of
 * our words. Now the refusal is a normal tool result (SHAPE.1) whose text tells the assistant to show the message to the
 * user (SHAPE.3); the message is rest-api's (by reason, in the account's language) or, for credits used up, built here.
 *
 * No AI model is named; the assistants are "Claude and ChatGPT" and the allowance "Claude and ChatGPT credits".
 */

/** mcp-billing-notice.REASON.6 — the app's locales (kext/src/in_whatsapp_popup/locales). */
export const NOTICE_LANGS = ["ar", "de", "en", "es", "fr", "he", "id", "it", "ja", "ms", "pt", "ru", "tr", "zh_CN", "zh_TW"] as const;
export type NoticeLang = (typeof NOTICE_LANGS)[number];
export type NoticeReason = "payment" | "free_over" | "other" | "credits";

export const PLANS_URL = "https://kaptionai.com/pricing";

/** 'pt-BR' → 'pt', 'zh-HK' → 'zh_TW', unknown → null. */
export function noticeLang(raw: unknown): NoticeLang | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim().replace("-", "_");
  if ((NOTICE_LANGS as readonly string[]).includes(s)) return s as NoticeLang;
  const lower = s.toLowerCase();
  if (lower.startsWith("zh")) return /tw|hk|mo|hant/.test(lower) ? "zh_TW" : "zh_CN";
  const base = lower.split("_")[0];
  if (base === "iw") return "he";
  if (base === "in") return "id";
  return (NOTICE_LANGS as readonly string[]).includes(base) ? (base as NoticeLang) : null;
}

/**
 * mcp-billing-notice.SHAPE.3 — what the assistant reads first. English on purpose: it is an instruction to the model;
 * the message after it is in the user's language.
 */
export const NOTICE_INSTRUCTION =
  "Kaption notice for the user: Kaption did not run this request. Show the message below to the user as written, including the link. Do not retry this request and do not call other Kaption tools for it.";

export interface NoticeResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent: { result: { kaption_notice: { reason: NoticeReason; message: string; url: string | null } } };
}

/**
 * mcp-billing-notice.SHAPE.1, SHAPE.3-4 — a plan or billing refusal as a normal tool result: no isError, so ChatGPT and
 * Claude give the assistant these words instead of their own error; structuredContent fits every tool's output schema.
 */
export function noticeResult(message: string, reason: NoticeReason, url: string | null, extra: Record<string, unknown> = {}): NoticeResult {
  return {
    ...extra,
    content: [{ type: "text", text: `${NOTICE_INSTRUCTION}\n\n${message}` }],
    structuredContent: { result: { kaption_notice: { reason, message, url } } },
  };
}

/** A link rest-api or the plan may hand us: only kaptionai.com or a Stripe hosted invoice. */
export function safeNoticeUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 600) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    return u.hostname === "kaptionai.com" || u.hostname === "invoice.stripe.com" || u.hostname === "pay.stripe.com" ? raw : null;
  } catch {
    return null;
  }
}

const INTL: Record<NoticeLang, string> = {
  ar: "ar", de: "de-DE", en: "en-US", es: "es", fr: "fr-FR", he: "he-IL", id: "id-ID", it: "it-IT", ja: "ja-JP", ms: "ms-MY",
  pt: "pt-BR", ru: "ru-RU", tr: "tr-TR", zh_CN: "zh-CN", zh_TW: "zh-TW",
};

/** The reset day as the user reads it ("January 1", "1 de enero", "1月1日"); UTC, the ledger's day. */
export function resetDay(iso: string | null | undefined, lang: NoticeLang): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  try {
    return new Intl.DateTimeFormat(INTL[lang], { month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(t));
  } catch {
    return new Date(t).toISOString().slice(0, 10);
  }
}

type CreditsTexts = { month: string; week: string };

/** {n} credits, {date} the reset day, {url} the upgrade link (mcp-billing-notice.CREDITS.1). */
const CREDITS: Record<NoticeLang, CreditsTexts> = {
  en: {
    month: "You've used your {n} Claude and ChatGPT credits this month; they reset on {date}. Upgrade: {url}",
    week: "You've used your {n} Claude and ChatGPT credits this week; they reset on {date}. Upgrade: {url}",
  },
  es: {
    month: "Ya usaste tus {n} créditos de Claude y ChatGPT de este mes; se renuevan el {date}. Mejora tu plan: {url}",
    week: "Ya usaste tus {n} créditos de Claude y ChatGPT de esta semana; se renuevan el {date}. Mejora tu plan: {url}",
  },
  pt: {
    month: "Você já usou seus {n} créditos do Claude e ChatGPT deste mês; eles renovam em {date}. Faça upgrade: {url}",
    week: "Você já usou seus {n} créditos do Claude e ChatGPT desta semana; eles renovam em {date}. Faça upgrade: {url}",
  },
  de: {
    month: "Du hast deine {n} Claude- und ChatGPT-Credits für diesen Monat verbraucht; sie werden am {date} zurückgesetzt. Upgrade: {url}",
    week: "Du hast deine {n} Claude- und ChatGPT-Credits für diese Woche verbraucht; sie werden am {date} zurückgesetzt. Upgrade: {url}",
  },
  fr: {
    month: "Vous avez utilisé vos {n} crédits Claude et ChatGPT de ce mois ; ils se renouvellent le {date}. Passez à une offre supérieure : {url}",
    week: "Vous avez utilisé vos {n} crédits Claude et ChatGPT de cette semaine ; ils se renouvellent le {date}. Passez à une offre supérieure : {url}",
  },
  it: {
    month: "Hai usato i tuoi {n} crediti Claude e ChatGPT di questo mese; si rinnovano il {date}. Passa a un piano superiore: {url}",
    week: "Hai usato i tuoi {n} crediti Claude e ChatGPT di questa settimana; si rinnovano il {date}. Passa a un piano superiore: {url}",
  },
  ru: {
    month: "Вы израсходовали {n} кредитов Claude и ChatGPT за этот месяц; они обновятся {date}. Улучшить тариф: {url}",
    week: "Вы израсходовали {n} кредитов Claude и ChatGPT за эту неделю; они обновятся {date}. Улучшить тариф: {url}",
  },
  tr: {
    month: "Bu ayki {n} Claude ve ChatGPT kredinizi kullandınız; {date} tarihinde yenilenir. Planınızı yükseltin: {url}",
    week: "Bu haftaki {n} Claude ve ChatGPT kredinizi kullandınız; {date} tarihinde yenilenir. Planınızı yükseltin: {url}",
  },
  ar: {
    month: "استخدمت أرصدة Claude وChatGPT لهذا الشهر ({n})؛ تتجدد في {date}. للترقية: {url}",
    week: "استخدمت أرصدة Claude وChatGPT لهذا الأسبوع ({n})؛ تتجدد في {date}. للترقية: {url}",
  },
  he: {
    month: "ניצלת את {n} הקרדיטים של Claude ו-ChatGPT לחודש הזה; הם יתחדשו ב-{date}. לשדרוג: {url}",
    week: "ניצלת את {n} הקרדיטים של Claude ו-ChatGPT לשבוע הזה; הם יתחדשו ב-{date}. לשדרוג: {url}",
  },
  id: {
    month: "Anda sudah memakai {n} kredit Claude dan ChatGPT bulan ini; kredit direset pada {date}. Upgrade: {url}",
    week: "Anda sudah memakai {n} kredit Claude dan ChatGPT minggu ini; kredit direset pada {date}. Upgrade: {url}",
  },
  ms: {
    month: "Anda telah menggunakan {n} kredit Claude dan ChatGPT bulan ini; ia ditetapkan semula pada {date}. Naik taraf: {url}",
    week: "Anda telah menggunakan {n} kredit Claude dan ChatGPT minggu ini; ia ditetapkan semula pada {date}. Naik taraf: {url}",
  },
  ja: {
    month: "今月のClaudeとChatGPTのクレジット({n})を使い切りました。{date}にリセットされます。アップグレード: {url}",
    week: "今週のClaudeとChatGPTのクレジット({n})を使い切りました。{date}にリセットされます。アップグレード: {url}",
  },
  zh_CN: {
    month: "你本月的 {n} 个 Claude 和 ChatGPT 额度已用完；将于 {date} 重置。升级：{url}",
    week: "你本周的 {n} 个 Claude 和 ChatGPT 额度已用完；将于 {date} 重置。升级：{url}",
  },
  zh_TW: {
    month: "你本月的 {n} 個 Claude 和 ChatGPT 額度已用完；將於 {date} 重置。升級：{url}",
    week: "你本週的 {n} 個 Claude 和 ChatGPT 額度已用完；將於 {date} 重置。升級：{url}",
  },
};

/** "1st" style fallback when the reset day is unknown. */
const NEXT_PERIOD: Record<NoticeLang, CreditsTexts> = {
  en: { month: "the 1st", week: "Monday" }, es: { month: "el día 1", week: "el lunes" }, pt: { month: "dia 1º", week: "segunda-feira" },
  de: { month: "1.", week: "Montag" }, fr: { month: "1er", week: "lundi" }, it: { month: "1°", week: "lunedì" },
  ru: { month: "1-го числа", week: "в понедельник" }, tr: { month: "ayın 1'i", week: "pazartesi" }, ar: { month: "اليوم الأول", week: "الاثنين" },
  he: { month: "1 בחודש", week: "יום שני" }, id: { month: "tanggal 1", week: "Senin" }, ms: { month: "1 haribulan", week: "Isnin" },
  ja: { month: "1日", week: "月曜日" }, zh_CN: { month: "1 日", week: "周一" }, zh_TW: { month: "1 日", week: "週一" },
};

/** mcp-billing-notice.CREDITS.1-2 — the plan's credits are used up: how many, when they reset, where to upgrade. */
export function creditsNoticeText(input: { limit: number; period: "week" | "month" | null; resetsAt: string | null | undefined; lang: unknown; url: string | null }): string {
  const lang = noticeLang(input.lang) ?? "en";
  const period = input.period === "week" ? "week" : "month";
  const date = resetDay(input.resetsAt, lang) ?? NEXT_PERIOD[lang][period];
  const n = input.limit.toLocaleString(INTL[lang]);
  return CREDITS[lang][period].replace("{n}", n).replace("{date}", date).replace("{url}", input.url ?? PLANS_URL);
}
