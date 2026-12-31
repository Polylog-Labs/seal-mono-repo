import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * The shell shows reviews, proof progress and account steps at the edge of the
 * page. A page may supply its own location for these steps. The newest wins.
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
 * On narrow screens the shell already presents panels as their own page.
 * Shield and Transfers use the tallest measured height to keep the panel
 * from shrinking during a step.
 */
export function usePageDock(keepHeight = false) {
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
    const unregister = () => {
      wide.removeEventListener("change", sync);
      withdraw?.();
    };
    if (!keepHeight) return unregister;
    let panel: HTMLElement | null = null;
    let floor = 0;
    const resize = new ResizeObserver(() => measure());
    function measure() {
      // The editor and review share a dialog. Start measuring at review so
      // the taller Shield form can't leave empty space under the action.
      const next = dock!.querySelector<HTMLElement>(
        ":scope > .dock-panel:not([hidden]) > .modal:not(.has-action-tabs)",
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
      unregister();
      panels.disconnect();
      resize.disconnect();
    };
  }, [dock, keepHeight]);
  return setDock;
}
