import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * The dock is where reviews, proof progress and account steps appear. It sits
 * beside the page instead of covering it, so nothing is modal.
 *
 * The shell provides one at the edge of the page. A page can offer its own
 * (the swap page puts it right beside the ticket); the newest one wins.
 */
let shell: HTMLElement | null = null;
const local: HTMLElement[] = [];
const listeners = new Set<() => void>();
const publish = () => {
  for (const listener of listeners) listener();
};
const current = () => local.at(-1) ?? shell;

/** The shell's dock, as a ref callback. */
export function registerDock(element: HTMLElement | null) {
  if (shell === element) return;
  shell = element;
  publish();
}

/** A page's own dock. Returns the function that withdraws it. */
export function offerDock(element: HTMLElement) {
  local.push(element);
  publish();
  return () => {
    const index = local.indexOf(element);
    if (index >= 0) local.splice(index, 1);
    publish();
  };
}

export function useDock() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    current,
    () => null,
  );
}

/**
 * A page's own dock, beside its main card: returns the ref callback for the
 * dock element. On narrow screens there is no room, so the shell's dock takes
 * panels as a page instead. A panel here gets `--panel-floor`, its tallest
 * height while it stays open, for pages whose panels never shrink (the Shield
 * and Transfers pages; the Swap page's panels size to what they show); when it
 * outgrows the row it extends below it, and the row's container gets
 * `--dock-overflow` of room.
 */
export function usePageDock() {
  const [dock, setDock] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!dock) return;
    const wide = matchMedia("(min-width: 1021px)");
    let withdraw: (() => void) | undefined;
    const sync = () => {
      withdraw?.();
      withdraw = wide.matches ? offerDock(dock) : undefined;
    };
    sync();
    wide.addEventListener("change", sync);
    const page = dock.parentElement!;
    let panel: HTMLElement | null = null;
    let floor = 0;
    const resize = new ResizeObserver(() => measure());
    function measure() {
      const next = dock!.querySelector<HTMLElement>(
        ":scope > .dock-panel:not([hidden]) > .modal",
      );
      if (next !== panel) {
        if (panel) resize.unobserve(panel);
        panel?.style.removeProperty("--panel-floor");
        panel = next;
        floor = 0;
        if (panel) resize.observe(panel);
      }
      // offsetHeight rounds up some rows. Writing that back as a minimum
      // would grow the observed panel during its own resize notification.
      const height = panel?.getBoundingClientRect().height ?? 0;
      if (panel && height > floor) {
        floor = height;
        panel.style.setProperty("--panel-floor", `${height}px`);
      }
      page.style.setProperty(
        "--dock-overflow",
        `${Math.max(0, height - dock!.getBoundingClientRect().height)}px`,
      );
    }
    const panels = new MutationObserver(() => measure());
    panels.observe(dock, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    resize.observe(dock);
    measure();
    return () => {
      wide.removeEventListener("change", sync);
      panels.disconnect();
      resize.disconnect();
      page.style.removeProperty("--dock-overflow");
      withdraw?.();
    };
  }, [dock]);
  return setDock;
}
