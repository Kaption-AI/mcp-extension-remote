/**
 * mcp-connect-flow.SETUP_SIGNIN.8 — Copy next to every code the relay shows: the copy itself (clipboard, fallback,
 * failure), the screens that use it, and the button's words in every relay language.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COPIED_MS, copyText } from "./copy-code";

const root = resolve(__dirname, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

describe("mcp-connect-flow.SETUP_SIGNIN.8 copy a shown code", () => {
  it("mcp-connect-flow.SETUP_SIGNIN.8 writes the exact code to the clipboard", async () => {
    const written: string[] = [];
    const ok = await copyText("ABCD-2345", { clipboard: { writeText: async (t) => { written.push(t); } } });
    expect(ok).toBe(true);
    expect(written).toEqual(["ABCD-2345"]);
  });

  it("mcp-connect-flow.SETUP_SIGNIN.8 falls back when the clipboard is missing or refused", async () => {
    const fallback: string[] = [];
    const execCopy = (t: string) => { fallback.push(t); return true; };
    expect(await copyText("ABCD-2345", { clipboard: { writeText: async () => { throw new Error("denied"); } }, execCopy })).toBe(true);
    expect(await copyText("WXYZ-6789", { clipboard: null, execCopy })).toBe(true);
    expect(fallback).toEqual(["ABCD-2345", "WXYZ-6789"]);
  });

  it("mcp-connect-flow.SETUP_SIGNIN.8 reports failure instead of saying Copied", async () => {
    expect(await copyText("ABCD-2345", { clipboard: null })).toBe(false);
    expect(await copyText("ABCD-2345", { clipboard: null, execCopy: () => { throw new Error("x"); } })).toBe(false);
    expect(await copyText("", { clipboard: { writeText: async () => undefined } })).toBe(false);
    expect(COPIED_MS).toBe(2000);
  });

  it("mcp-connect-flow.SETUP_SIGNIN.8 the setup code and the extension's token both have Copy, selectable as one piece", () => {
    const component = read("app/CopyCode.tsx");
    expect(component).toContain("select-all");
    expect(component).toContain('type="button"');
    expect(component).toContain('aria-live="polite"');
    expect(read("app/authorize/SetupSignIn.tsx")).toMatch(/<CopyCode code=\{started\.code\}/);
    expect(read("app/ext-auth/page.tsx")).toMatch(/<CopyCode code=\{cloudToken\}/);
  });

  it("mcp-connect-flow.SETUP_SIGNIN.8 Copy and Copied exist in every relay language", () => {
    const files = readdirSync(resolve(root, "app/locales")).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const f of files) {
      const d = JSON.parse(read(`app/locales/${f}`)) as Record<string, string>;
      expect(d["connect.copy"], f).toBeTruthy();
      expect(d["connect.copied"], f).toBeTruthy();
    }
  });
});
