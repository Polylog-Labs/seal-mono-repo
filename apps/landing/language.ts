import {
  activate,
  currentLocale,
  isLocale,
  type Catalog,
} from "../shared/i18n/core";

const catalogs = import.meta.glob<{ default: Catalog }>(
  "../shared/i18n/locales/*/landing.json",
);

/** Each language is a page of its own; its HTML says which one it is. */
export async function loadLanguage() {
  const locale = document.documentElement.lang;
  if (!isLocale(locale) || locale === "en") return;
  // Links keep the page's language even if its catalog can't load.
  activate(locale);
  try {
    const load = catalogs[`../shared/i18n/locales/${locale}/landing.json`];
    activate(locale, (await load()).default);
  } catch {
    /* The page's own HTML is translated already; what scripts add stays in English. */
  }
}

/** An app link that opens in this page's language. The app is another origin with its own storage. */
export function inLanguage(url: URL) {
  if (currentLocale() !== "en") url.searchParams.set("lang", currentLocale());
  return url;
}
