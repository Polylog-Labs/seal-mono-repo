/** The landing page in each language: `/` in English, `/ru` and so on from the same HTML. */
import { readFileSync } from "node:fs";
import { LOCALES, type Catalog, type Locale } from "../shared/i18n/core.ts";
import { localize } from "./localize.ts";

const SITE = "https://sealpool.app";
export const HERO = "Keep your onchain<0/>financial life<1/><2>private.</2>";
const HERO_PHRASE = "Keep your onchain\nfinancial life\n*private.*";
export const pagePath = (locale: Locale) =>
  locale === "en" ? "/" : `/${locale}`;

function catalogOf(locale: Locale): Catalog {
  let catalog: Catalog = {};
  try {
    catalog = JSON.parse(
      readFileSync(
        new URL(
          `../shared/i18n/locales/${locale}/landing.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // The heading is the cipher's first phrase, so the two always agree.
  const lines = String(catalog[HERO_PHRASE] ?? "").split("\n");
  return lines.length === 3
    ? {
        ...catalog,
        [HERO]: `${lines[0]}<0/>${lines[1]}<1/><2>${lines[2].replace(/^\*|\*$/g, "")}</2>`,
      }
    : catalog;
}

/** `html` is the built English page. */
export function page(html: string, locale: Locale): string {
  const url = SITE + pagePath(locale);
  const alternates = [
    ...LOCALES.map(
      (entry) =>
        `<link rel="alternate" hreflang="${entry.locale}" href="${SITE}${pagePath(entry.locale)}" />`,
    ),
    `<link rel="alternate" hreflang="x-default" href="${SITE}/" />`,
  ].join("\n    ");
  const languages = LOCALES.map(
    (entry) =>
      `<a href="${pagePath(entry.locale)}" lang="${entry.locale}" hreflang="${entry.locale}"${entry.locale === locale ? ' aria-current="true"' : ""}>${entry.name}</a>`,
  ).join("");
  const translated = locale === "en" ? html : localize(html, catalogOf(locale));
  return translated
    .replace('<html lang="en">', `<html lang="${locale}">`)
    .replace("<!--alternates-->", alternates)
    .replace("<!--languages-->", languages)
    .replace(
      `<link rel="canonical" href="${SITE}/" />`,
      `<link rel="canonical" href="${url}" />`,
    )
    .replace(
      `<meta property="og:url" content="${SITE}/" />`,
      `<meta property="og:url" content="${url}" />`,
    );
}
