export type NavigatorLike = Pick<
  Navigator,
  "userAgent" | "platform" | "maxTouchPoints"
> & {
  /** Client hints: Chromium (desktop and Android) has them, WebKit does not. */
  userAgentData?: unknown;
};

export type AppleDevice = "iphone" | "ipad" | "mac";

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
 * iOS WebKit exposes buttons with aria-haspopup as untyped controls in
 * the system accessibility tree. Keep the button role and aria-expanded
 * there. Other platforms can also announce the type of popup.
 */
export function popupType(
  kind: "dialog" | "menu" | "listbox",
  nav?: NavigatorLike,
) {
  const device = appleWebKit(nav)?.device;
  return device === "iphone" || device === "ipad" ? undefined : kind;
}
