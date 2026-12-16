import {
  appleWebKit,
  type AppleDevice,
  type NavigatorLike,
} from "../../shared/apple-webkit";
import { en } from "../../shared/i18n/core";
import { appShell } from "./platform/shell";

/**
 * SEAL runs in current desktop and Android browsers, and in Safari and every other browser on
 * iPhone, iPad and Mac (all WebKit). WebKit has one difference that matters for a wallet: a site
 * opened in a browser tab can lose everything it saved after 7 days without a visit (Intelligent
 * Tracking Prevention). A web app added to the Home Screen (or, on a Mac, to the Dock) keeps its
 * own storage and day counter, so there the app says nothing. In a tab it states the risk in one
 * sentence, with the steps to add SEAL there.
 */

export interface BrowserNotice {
  device: AppleDevice;
  /** Safari itself, rather than another iOS browser on the same engine. */
  safari: boolean;
  message: string;
}

/** Opened from the Home Screen or the Dock, not in a browser tab. */
export function standaloneApp(
  win:
    | (Pick<Window, "matchMedia"> & { navigator?: object })
    | undefined = typeof window === "undefined" ? undefined : window,
) {
  if (!win) return false;
  try {
    // iOS Safari's own flag, older than display-mode support.
    if (
      (win.navigator as { standalone?: boolean } | undefined)?.standalone ===
      true
    )
      return true;
    return Boolean(
      win.matchMedia?.("(display-mode: standalone)").matches ||
        win.matchMedia?.("(display-mode: fullscreen)").matches,
    );
  } catch {
    return false;
  }
}

/**
 * The WebKit storage notice for this browser, or nothing (other engines, Home Screen apps, the
 * SEAL app, whose storage no browser policy clears).
 */
export function browserNotice(
  nav: NavigatorLike | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator,
  standalone = appShell || standaloneApp(),
): BrowserNotice | undefined {
  const apple = appleWebKit(nav);
  if (!apple || standalone) return undefined;
  const browser = apple.safari ? "Safari" : en("this browser");
  const message =
    apple.device === "mac"
      ? en`In ${browser}, a site’s data can be cleared after 7 days without a visit.`
      : en`On ${apple.device === "iphone" ? "iPhone" : "iPad"}, ${browser} can clear a site’s data after 7 days without a visit.`;
  return { ...apple, message };
}

/**
 * What a browser lacks that an account can't work without, if anything. Decided by feature, not
 * by name: any engine with these runs SEAL (WebAssembly is optional, Argon2 falls back to JS).
 */
export function unsupportedBrowser(
  env: {
    crypto?: { subtle?: unknown };
    indexedDB?: unknown;
    Worker?: unknown;
  } = globalThis as never,
): string | undefined {
  const missing = [
    !env.crypto?.subtle && "Web Crypto",
    !env.indexedDB && en("IndexedDB storage"),
  ].filter(Boolean);
  if (!missing.length) return undefined;
  if (missing.length === 2)
    return en(
      "This browser has no Web Crypto or IndexedDB storage, which SEAL needs to keep your account encrypted on this device. Update it, leave private browsing, or use another browser.",
    );
  return en`This browser has no ${missing[0]}, which SEAL needs to keep your account encrypted on this device. Update it, leave private browsing, or use another browser.`;
}

/**
 * Asks the browser not to evict this site's storage under pressure. Granted silently in
 * Chromium and Safari where it applies (Home Screen apps, engaged sites); Firefox may ask once.
 * Asked once per page, only after an account is opened, and never if already granted.
 */
let persistAsked: Promise<boolean> | undefined;
export function persistStorage(
  storage:
    | Pick<StorageManager, "persist" | "persisted">
    | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.storage,
): Promise<boolean> {
  if (!storage?.persist) return Promise.resolve(false);
  persistAsked ??= (async () => {
    try {
      if (await storage.persisted?.()) return true;
      return await storage.persist();
    } catch {
      return false;
    }
  })();
  return persistAsked;
}
/** Tests only. */
export const resetPersistStorage = () => {
  persistAsked = undefined;
};
