import type { Metadata, Viewport } from "next";
import "./globals.css";
import { LanguageProvider } from "./LanguageProvider";
import { getServerLanguage } from "./i18n-server";
import { languageDir } from "./language";
import PageChrome from "./PageChrome";

export const metadata: Metadata = {
  title: "Kaption MCP",
  description: "Cloud MCP relay for WhatsApp",
};

// kaptionai.com's look follows the system theme (app/globals.css); the browser UI matches it.
export const viewport: Viewport = {
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f8fafc" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0e10" },
  ],
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // mcp.CONNECT_CODE.8 — <html lang> and every page's text follow the same choice.
  const { lang, source } = await getServerLanguage();
  return (
    // mcp-relay-i18n.RTL.1 — Hebrew and Arabic pages render right to left.
    <html lang={lang} dir={languageDir(lang)}>
      <head>
        <link rel="preload" href="/fonts/mulish-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body className="min-h-screen font-sans">
        <LanguageProvider initial={lang} source={source}>
          <PageChrome>{children}</PageChrome>
        </LanguageProvider>
      </body>
    </html>
  );
}
