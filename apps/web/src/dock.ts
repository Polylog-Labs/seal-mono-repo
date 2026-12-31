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

/** On wide screens each step sizes the dock to its current content.
 * The shell already presents panels on their own page on narrow screens. */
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
    return () => {
      wide.removeEventListener("change", sync);
      withdraw?.();
    };
  }, [dock]);
  return setDock;
}
