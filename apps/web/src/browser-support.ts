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

type NavigatorLike = Pick<
  Navigator,
  "userAgent" | "platform" | "maxTouchPoints"
> & {
  /** Client hints: Chromium (desktop and Android) has them, WebKit does not. */
  userAgentData?: unknown;
};

export type AppleDevice = "iphone" | "ipad" | "mac";
export interface BrowserNotice {
  device: AppleDevice;
  /** Safari itself, rather than another iOS browser on the same engine. */
  safari: boolean;
  message: string;
}

/** Which Apple WebKit browser this is, if any. Other engines (and Chrome on a Mac) return undefined. */
export function appleWebKit(
  nav: NavigatorLike | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator,
): { device: AppleDevice; safari: boolean } | undefined {
  if (!nav) return undefined;
  // Chromium exposes client hints even when its user agent string is overridden, as in a
  // desktop browser's phone view, which sends Safari's iPhone string. No WebKit browser has them.
  if (nav.userAgentData) return undefined;
  const ua = nav.userAgent ?? "";
  // Desktop Chrome, Brave, Edge and Firefox name their engine. No iPhone or iPad browser does:
  // there they call themselves CriOS, FxiOS or EdgiOS, or send Safari's desktop string.
  const iosBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua);
  const desktopEngine =
    /\b(Chrome|Chromium|Firefox|Edg)\//.test(ua) && !iosBrowser;
  if (/iPhone|iPod/.test(ua)) return { device: "iphone", safari: !iosBrowser };
  // iPadOS reports a Mac with a touch screen. A desktop browser on a Mac can report touch points
  // as well (DevTools touch emulation, an attached touch display), so it never counts as one.
  if (
    /iPad/.test(ua) ||
    (!desktopEngine &&
      nav.platform === "MacIntel" &&
      (nav.maxTouchPoints ?? 0) > 1)
  )
    return { device: "ipad", safari: !iosBrowser };
  const webkitOnly =
    /AppleWebKit/.test(ua) &&
    /Macintosh/.test(ua) &&
    !/Chrome|Chromium|CriOS|Edg\/|EdgiOS|OPR|Firefox|FxiOS|Brave/.test(ua);
  return webkitOnly ? { device: "mac", safari: true } : undefined;
}

/**
 * On iOS, WebKit exposes a button with aria-haspopup="dialog" as an
 * untyped element in the system accessibility tree. Keep the button and
 * its expanded state there. Other platforms can announce the dialog too.
 */
export function dialogPopup(nav?: NavigatorLike) {
  const device = appleWebKit(nav)?.device;
  return device === "iphone" || device === "ipad" ? undefined : "dialog";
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
