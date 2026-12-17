/** UIKit renders the controls. Keep the same navigation handlers, translation
 * and keyboard rules as the web shell, including its fallback when unavailable. */
interface TabsHost {
  postMessage(state: object): Promise<boolean>;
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
  function update() {
    const host = tabsHost();
    if (!host) return;
    const list = buttons();
    const visible = nav.getClientRects().length && !nav.closest("[inert]");
    const selected = list.findIndex((button) =>
      button.classList.contains("active"),
    );
    const request = ++version;
    const state = visible
      ? {
          tabs: list.map((button) => button.getAttribute("aria-label")),
          selected,
          dark: root.dataset.theme === "blue",
          badge: nav.querySelector(".nav-count")?.textContent,
          count: nav.querySelector("#incoming-mobile")?.textContent,
        }
      : {};
    void host
      .postMessage(state)
      .catch(() => false)
      .then((shown) => {
        if (request === version) nav.toggleAttribute("data-native-tabs", shown);
      });
  }
  function tap(event: Event) {
    const index = (event as CustomEvent).detail;
    if (
      nav.hasAttribute("data-native-tabs") &&
      !nav.closest("[inert]") &&
      Number.isInteger(index)
    )
      buttons()[index]?.click();
  }
  const observer = new MutationObserver(update);
  observer.observe(nav, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ["class", "aria-label", "inert"],
  });
  observer.observe(root, { attributeFilter: ["data-theme", "data-keyboard"] });
  if (nav.parentElement)
    observer.observe(nav.parentElement, { attributeFilter: ["inert"] });
  const size = new ResizeObserver(update);
  size.observe(nav);
  function hide() {
    version++;
    nav.removeAttribute("data-native-tabs");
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
