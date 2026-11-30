import type { Config } from "tailwindcss";

/**
 * Kaption Signal, the kaptionai.com look (landing repo: docs/redesign/BRIEF.md, src/styles/signal.css).
 *
 * The pages keep their neutral/green class names; this file points those names at the Signal tokens in
 * app/globals.css, which switch between light and dark with the visitor's system setting. Text, fill and border get
 * their own maps because one neutral step plays different roles: `text-neutral-950` is ink on a green button while
 * `bg-neutral-950` is an input's fill.
 */
const v = (name: string) => `rgb(var(--k-${name}) / <alpha-value>)`;

const textNeutral = {
  50: v("ink"),
  100: v("ink"),
  200: v("ink-2"),
  300: v("ink-3"),
  400: v("muted"),
  500: v("muted"),
  600: v("muted"),
  700: v("ink-3"),
  800: v("ink-2"),
  900: v("ink"),
  950: v("on-field"),
};
const bgNeutral = {
  50: v("soft"),
  100: v("soft"),
  200: v("soft"),
  300: v("hairline"),
  400: v("hairline"),
  500: v("muted"),
  600: v("muted"),
  700: v("soft-2"),
  800: v("soft"),
  900: v("card"),
  950: v("well"),
};
const borderNeutral = {
  50: v("hairline"),
  100: v("hairline"),
  200: v("hairline"),
  300: v("hairline"),
  400: v("edge-hover"),
  500: v("edge-hover"),
  600: v("edge"),
  700: v("edge"),
  800: v("hairline"),
  900: v("hairline"),
  950: v("hairline"),
};
const green = {
  50: v("field-tint"),
  100: v("field-tint"),
  200: v("link-hover"),
  300: v("link-hover"),
  400: v("link"),
  500: v("field"),
  600: v("field-hover"),
  700: v("field-hover"),
  800: v("ink"),
  900: v("ink"),
  950: v("ink"),
};
const textGreen = { ...green, 500: v("link"), 600: v("link") };
const red = { 400: v("danger"), 500: v("danger"), 600: v("danger") };
const amber = {
  50: v("warn-ink"),
  100: v("warn-ink"),
  200: v("warn-ink-2"),
  300: v("warn-ink-2"),
  400: v("warn"),
  500: v("warn"),
  600: v("warn"),
};

const config = {
  content: ["./app/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Mulish", "system-ui", "-apple-system", '"Segoe UI"', "sans-serif"],
        mono: ['"JetBrains Mono"', "ui-monospace", "Menlo", "monospace"],
      },
      colors: { neutral: bgNeutral, green, red, amber },
      textColor: { neutral: textNeutral, green: textGreen },
      borderColor: { neutral: borderNeutral },
      divideColor: { neutral: borderNeutral },
      // Signal shapes: buttons and inputs 6px, cards 10px.
      borderRadius: { md: "6px", lg: "6px", xl: "10px" },
      boxShadow: {
        stamp: "4px 4px 0 0 rgb(var(--k-stamp))",
        "stamp-sm": "2px 2px 0 0 rgb(var(--k-stamp))",
        "stamp-lg": "8px 8px 0 0 rgb(var(--k-stamp))",
      },
    },
  },
  plugins: [],
} satisfies Config;

export default config;
