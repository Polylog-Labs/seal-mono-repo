import { useSyncExternalStore } from "react";
import {
  activate,
  currentLocale,
  isLocale,
  onLocale,
  type Catalog,
  type Locale,
} from "../../shared/i18n/core";

/** A manual choice lives beside the theme, never in the account file. */
export const LANGUAGE_KEY = "seal:language";
type LanguagePreference = Locale | "system";
let preference: LanguagePreference = "system";
declare global {
  interface Window {
    __SEAL_IOS_LANGUAGE__?: string;
  }
}

/** iOS matches the device or per-app language to the bundle before the wallet starts. */
export function systemLanguage(): Locale {
  const match =
    import.meta.env.VITE_SHELL === "app" && window.__SEAL_IOS_LANGUAGE__;
  if (match === "zh-Hans") return "zh-CN";
  return isLocale(match) ? match : "en";
}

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
    if (isLocale(saved)) {
      preference = saved;
      return saved;
    }
  } catch {
    /* Storage may be disabled in a private browser. */
  }
  preference = "system";
  return systemLanguage();
}

function save(choice: LanguagePreference) {
  preference = choice;
  try {
    if (choice === "system") localStorage.removeItem(LANGUAGE_KEY);
    else localStorage.setItem(LANGUAGE_KEY, choice);
  } catch {
    /* The language still works for this session. */
  }
}

/** Loads and shows `locale`. A catalog that fails to load leaves the language as it is. */
export async function showLanguage(locale: Locale, onLoaded?: () => void) {
  const turn = ++asked;
  const parts = await Promise.all(
    Object.entries(catalogs)
      .filter(([path]) => path.includes(`/locales/${locale}/`))
      .map(([, load]) => load()),
  );
  // A later choice made while this one loaded wins.
  if (turn !== asked) return;
  onLoaded?.();
  activate(locale, Object.assign({}, ...parts.map((part) => part.default)));
  document.documentElement.lang = locale;
}

export function chooseLanguage(choice: LanguagePreference) {
  return showLanguage(choice === "system" ? systemLanguage() : choice, () =>
    save(choice),
  );
}

export const useLanguagePreference = () =>
  useSyncExternalStore(onLocale, () => preference);

/** Re-renders with the language; returns it. */
export const useLocale = () =>
  useSyncExternalStore(onLocale, currentLocale, currentLocale);

/** Another tab's choice applies here too. */
export function followLanguage() {
  window.addEventListener("storage", (event) => {
    if (event.key !== LANGUAGE_KEY) return;
    const choice = event.newValue ?? "system";
    if (choice !== "system" && !isLocale(choice)) return;
    void showLanguage(choice === "system" ? systemLanguage() : choice, () => {
      preference = choice;
    }).catch(() => {});
  });
}
