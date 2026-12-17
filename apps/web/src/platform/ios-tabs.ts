/** UIKit renders the controls. Keep the same navigation handlers, translation
 * and keyboard rules as the web shell, including its fallback when unavailable. */
interface TabsHost {
  /** The native bar's height in points, or zero while hidden. */
  postMessage(state: object): Promise<number>;
}

function tabsHost(): TabsHost | undefined {
  const host = window as Window & {
    webkit?: { messageHandlers?: { sealTabs?: TabsHost } };
  };
  return host.webkit?.messageHandlers?.sealTabs;
}

export function syncIPhoneTabs(nav: HTMLElement) {
  const root = document.documentElement;
  const buttons = () => Array.from(nav.querySelectorAll("button"));
  let version = 0;
  function setHeight(height: number) {
    const shown = Number.isFinite(height) && height > 0;
    nav.toggleAttribute("data-native-tabs", shown);
    if (shown) root.style.setProperty("--ios-tab-height", `${height}px`);
    else root.style.removeProperty("--ios-tab-height");
  }
  function update() {
    const request = ++version;
    const host = tabsHost();
    if (!host) return setHeight(0);
    const list = buttons();
    const visible = nav.getClientRects().length && !nav.closest("[inert]");
    const selected = list.findIndex((button) =>
      button.classList.contains("active"),
    );
    const state = visible
      ? {
          tabs: list.map((button) => button.getAttribute("aria-label")),
          selected,
          locked: nav.hasAttribute("data-locked"),
          dark: root.dataset.theme === "blue",
          badge: nav.querySelector(".nav-count")?.textContent,
          count: nav.querySelector("#incoming-mobile")?.textContent,
        }
      : {};
    void host
      .postMessage(state)
      .catch(() => 0)
      .then((height) => {
        if (request === version) setHeight(height);
      });
  }
  function tap(event: Event) {
    const index = (event as CustomEvent).detail;
    if (
      nav.hasAttribute("data-native-tabs") &&
      !nav.closest("[inert]") &&
      !nav.hasAttribute("data-locked") &&
      Number.isInteger(index)
    )
      buttons()[index]?.click();
  }
  const observer = new MutationObserver(update);
  observer.observe(nav, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ["class", "aria-label", "inert", "data-locked"],
  });
  observer.observe(root, { attributeFilter: ["data-theme", "data-keyboard"] });
  if (nav.parentElement)
    observer.observe(nav.parentElement, { attributeFilter: ["inert"] });
  const size = new ResizeObserver(update);
  size.observe(nav);
  function hide() {
    version++;
    setHeight(0);
    void tabsHost()
      ?.postMessage({})
      .catch(() => {});
  }
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", update);
  window.addEventListener("seal-tab", tap);
  window.addEventListener("seal-tabs-ready", update);
  window.addEventListener("resize", update);
  update();
  return () => {
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", update);
    observer.disconnect();
    size.disconnect();
    window.removeEventListener("seal-tab", tap);
    window.removeEventListener("seal-tabs-ready", update);
    window.removeEventListener("resize", update);
    hide();
  };
}
