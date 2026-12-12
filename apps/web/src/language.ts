import { useSyncExternalStore } from "react";
import {
  activate,
  currentLocale,
  isLocale,
  onLocale,
  type Catalog,
  type Locale,
} from "../../shared/i18n/core";

/**
 * The language of this browser: English unless the person chose another one. It is kept beside
 * the theme, never in the account file. `?lang=` on arrival (from the landing page) sets it.
 */
export const LANGUAGE_KEY = "seal:language";
// Each catalog is its own chunk: only the chosen language is downloaded.
const catalogs = import.meta.glob<{ default: Catalog }>(
  "../../shared/i18n/locales/*/*.json",
);
let asked = 0;

/** The language to start in, with `?lang=` taken out of the address. */
export function startingLanguage(): Locale {
  const url = new URL(location.href);
  const linked = url.searchParams.get("lang");
  if (linked !== null) {
    url.searchParams.delete("lang");
    history.replaceState(
      history.state,
      "",
      url.pathname + url.search + url.hash,
    );
    if (isLocale(linked)) {
      save(linked);
      return linked;
    }
  }
  try {
    const saved = localStorage.getItem(LANGUAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    /* Storage may be disabled in a private browser. */
  }
  return "en";
}

function save(locale: Locale) {
  try {
    localStorage.setItem(LANGUAGE_KEY, locale);
  } catch {
    /* The language still works for this session. */
  }
}

/** Loads and shows `locale`. A catalog that fails to load leaves the language as it is. */
export async function showLanguage(locale: Locale) {
  const turn = ++asked;
  const parts = await Promise.all(
    Object.entries(catalogs)
      .filter(([path]) => path.includes(`/locales/${locale}/`))
      .map(([, load]) => load()),
  );
  // A later choice made while this one loaded wins.
  if (turn !== asked) return;
  activate(locale, Object.assign({}, ...parts.map((part) => part.default)));
  document.documentElement.lang = locale;
}

export async function chooseLanguage(locale: Locale) {
  save(locale);
  await showLanguage(locale);
}

/** Re-renders with the language; returns it. */
export const useLocale = () =>
  useSyncExternalStore(onLocale, currentLocale, currentLocale);

/** Another tab's choice applies here too. */
export function followLanguage() {
  window.addEventListener("storage", (event) => {
    if (event.key === LANGUAGE_KEY && isLocale(event.newValue))
      void showLanguage(event.newValue).catch(() => {});
  });
}
