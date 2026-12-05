import { expect } from "vitest";
import { NOTICE_INSTRUCTION } from "../billing-notice";

/**
 * mcp-billing-notice.SHAPE.1, SHAPE.3-4 — the result is a plan/billing notice (no isError, the instruction first,
 * structuredContent kaption_notice); answers the message shown to the user.
 */
export function noticeOf(res: any): string {
  expect(res.isError).toBeFalsy();
  const text = String(res.content?.[0]?.text ?? "");
  expect(text.startsWith(`${NOTICE_INSTRUCTION}\n\n`)).toBe(true);
  const message = text.slice(NOTICE_INSTRUCTION.length + 2);
  expect(res.structuredContent?.result?.kaption_notice?.message).toBe(message);
  return message;
}
