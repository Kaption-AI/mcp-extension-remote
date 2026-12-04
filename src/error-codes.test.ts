import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { documentedCodes, ERROR_GROUPS } from "./error-codes";
import { defaultProblemCode, problemType } from "./problem";

const ROOT = path.resolve(__dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "node_modules" || name === "locales" ? [] : sources(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !full.includes("test-support") ? [full] : [];
  });
}

// Values that look like codes in the scan but never reach an answer: internal results mapped to a public code
// (busy → request_busy, …), usage outcomes and type names.
const NOT_PUBLIC = new Set(["busy", "decided", "expired", "refused", "offline", "number", "string"]);

const PATTERNS = [
  /\bcode\??:\s*"([a-z][a-z0-9_]+)"/g,
  /dpopError:\s*"([a-z][a-z0-9_]+)"/g,
  /legacyProblem\(\s*\d+,\s*"([a-z0-9_]+)"/g,
  /\bcode = "([a-z_]+)"/g,
  /\berror:\s*"([a-z][a-z0-9_]+)"/g,
];

describe("api-mode.DOCS.6 developer page error anchors", () => {
  it("documents every problem code used in the source", () => {
    const used = new Set<string>();
    // app/language.ts lists the UI languages ({ code: "pt", … }), not error codes.
    for (const file of [...sources(path.join(ROOT, "src")), ...sources(path.join(ROOT, "app"))].filter((f) => !f.endsWith(path.join("app", "language.ts")))) {
      const text = readFileSync(file, "utf8");
      for (const re of PATTERNS) for (const m of text.matchAll(re)) used.add(m[1]);
    }
    const documented = documentedCodes();
    const missing = [...used].filter((c) => !NOT_PUBLIC.has(c) && !documented.has(c)).sort();
    expect(missing).toEqual([]);
  });

  it("documents every generic status code", () => {
    const documented = documentedCodes();
    for (const status of [400, 401, 403, 404, 405, 406, 409, 410, 413, 415, 422, 426, 429, 500, 501, 502, 503, 504]) {
      expect(documented.has(defaultProblemCode(status)), defaultProblemCode(status)).toBe(true);
    }
  });

  it("points problem types at the page's anchors", () => {
    expect(problemType("invalid_token")).toBe("https://mcp.kaptionai.com/docs/api#errors-invalid_token");
  });

  it("has no code twice inside one group", () => {
    for (const g of ERROR_GROUPS) expect(new Set(g.codes.map((c) => c.code)).size).toBe(g.codes.length);
  });
});
