import { afterEach, describe, expect, it, vi } from "vitest";
import { appleWebKit, popupType } from "../../shared/apple-webkit";
import {
  browserNotice,
  persistStorage,
  resetPersistStorage,
  standaloneApp,
  unsupportedBrowser,
} from "./browser-support";

const nav = (userAgent: string, platform = "MacIntel", maxTouchPoints = 0) => ({
  userAgent,
  platform,
  maxTouchPoints,
});
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1";
const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const OTHER_ENGINES = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0",
  "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
];

afterEach(() => resetPersistStorage());

it("keeps the native button role for popup controls on iOS", () => {
  for (const kind of ["dialog", "menu", "listbox"] as const) {
    expect(popupType(kind, nav(IPHONE_SAFARI, "iPhone", 5))).toBeUndefined();
    expect(popupType(kind, nav(IPHONE_CHROME, "iPhone", 5))).toBeUndefined();
    expect(popupType(kind, nav(MAC_SAFARI, "MacIntel", 5))).toBeUndefined();
    expect(popupType(kind, nav(MAC_SAFARI))).toBe(kind);
    for (const ua of OTHER_ENGINES) expect(popupType(kind, nav(ua))).toBe(kind);
  }
});

describe("browser notice", () => {
  it("tells iPhone Safari in a tab about the 7-day limit and the Home Screen, not that it is unsupported", () => {
    const notice = browserNotice(nav(IPHONE_SAFARI, "iPhone", 5), false);
    expect(notice).toMatchObject({ device: "iphone", safari: true });
    expect(notice?.message).toBe(
      "On iPhone, Safari can clear a site’s data after 7 days without a visit.",
    );
    expect(notice?.message).not.toMatch(/support/);
  });

  it("says nothing in a desktop Chromium's phone view, which sends Safari's iPhone string", () => {
    expect(
      browserNotice(
        { ...nav(IPHONE_SAFARI, "iPhone", 5), userAgentData: { brands: [] } },
        false,
      ),
    ).toBeUndefined();
  });

  it("says nothing in a Home Screen app, which has its own storage and day counter", () => {
    expect(browserNotice(nav(IPHONE_SAFARI, "iPhone", 5), true)).toBeUndefined();
    expect(browserNotice(nav(MAC_SAFARI), true)).toBeUndefined();
  });

  it("names the engine honestly: other iOS browsers, iPadOS as a Mac, Safari on a Mac", () => {
    expect(browserNotice(nav(IPHONE_CHROME, "iPhone", 5), false)).toMatchObject({
      device: "iphone",
      safari: false,
      message: expect.stringMatching(/^On iPhone, this browser can clear/),
    });
    // iPadOS presents itself as a Mac with a touch screen.
    expect(browserNotice(nav(MAC_SAFARI, "MacIntel", 5), false)).toMatchObject({
      device: "ipad",
      message: expect.stringMatching(/^On iPad, Safari/),
    });
    expect(browserNotice(nav(MAC_SAFARI), false)).toMatchObject({
      device: "mac",
      message: expect.stringMatching(/^In Safari, a site’s data can be cleared/),
    });
  });

  it("leaves other engines alone, even on a Mac that reports touch points", () => {
    for (const ua of OTHER_ENGINES)
      for (const touch of [0, 1, 5, 10]) {
        expect(appleWebKit(nav(ua, "MacIntel", touch))).toBeUndefined();
        expect(browserNotice(nav(ua, "MacIntel", touch), false)).toBeUndefined();
      }
  });
});

describe("standalone detection", () => {
  const win = (standalone: boolean | undefined, display: string | null) => ({
    navigator: { standalone },
    matchMedia: (query: string) =>
      ({ matches: display !== null && query.includes(display) }) as MediaQueryList,
  });
  it("recognizes iOS navigator.standalone and display-mode standalone", () => {
    expect(standaloneApp(win(true, null))).toBe(true);
    expect(standaloneApp(win(undefined, "standalone"))).toBe(true);
    expect(standaloneApp(win(false, "browser"))).toBe(false);
    expect(standaloneApp(undefined)).toBe(false);
  });
});

describe("unsupported browsers", () => {
  it("is decided by the features an account needs, not by name", () => {
    expect(
      unsupportedBrowser({ crypto: { subtle: {} }, indexedDB: {} }),
    ).toBeUndefined();
    expect(unsupportedBrowser({ crypto: {}, indexedDB: {} })).toMatch(
      /no Web Crypto/,
    );
    expect(unsupportedBrowser({ crypto: { subtle: {} } })).toMatch(
      /no IndexedDB storage/,
    );
  });
});

describe("persistent storage", () => {
  it("asks once, and not at all when already granted", async () => {
    const persist = vi.fn(async () => true);
    expect(await persistStorage({ persist, persisted: async () => false })).toBe(true);
    expect(await persistStorage({ persist, persisted: async () => false })).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
    resetPersistStorage();
    const never = vi.fn(async () => true);
    expect(await persistStorage({ persist: never, persisted: async () => true })).toBe(true);
    expect(never).not.toHaveBeenCalled();
  });

  it("never throws where the API is missing or refuses", async () => {
    expect(await persistStorage(undefined)).toBe(false);
    expect(
      await persistStorage({
        persist: async () => {
          throw new Error("no");
        },
        persisted: async () => false,
      }),
    ).toBe(false);
  });
});
