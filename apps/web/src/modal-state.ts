import { createContext } from "react";
import { flushSync } from "react-dom";

const dialogs: HTMLElement[] = [];
const dismissals = new Map<HTMLElement, () => void>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => dialogs.at(-1);
export const ModalScope = createContext<HTMLElement | undefined>(undefined);
export const modalActivity = { subscribe, getSnapshot };
export const isTopModal = (dialog: HTMLElement | null) =>
  dialog === getSnapshot();

/**
 * Closes the open panels as their ✕ would, newest first. A review's ✕ goes back to its form, so
 * the form's is pressed next. One that can't be closed now stays.
 */
export function dismissModals() {
  for (let pass = 0; pass < 3 && dialogs.length; pass++)
    flushSync(() => {
      for (const dialog of [...dialogs].reverse()) dismissals.get(dialog)?.();
    });
}

/** One Back action goes up one step, including from review to the form.
 * A locked panel consumes Back without allowing navigation behind it. */
export function backFromPanel() {
  const dialog = getSnapshot();
  if (!dialog) return false;
  dismissals.get(dialog)?.();
  return true;
}

/** Tracks the stack of docked panels; only the newest one is shown. `dismiss` presses its ✕. */
export function registerModal(dialog: HTMLElement, dismiss: () => void) {
  dialogs.push(dialog);
  dismissals.set(dialog, dismiss);
  const publish = () => {
    for (const entry of dialogs) {
      entry.inert = entry !== getSnapshot();
      if (entry.inert) entry.setAttribute("aria-hidden", "true");
      else entry.removeAttribute("aria-hidden");
    }
    for (const listener of listeners) listener();
  };
  publish();
  return () => {
    dialogs.splice(dialogs.indexOf(dialog), 1);
    dismissals.delete(dialog);
    publish();
  };
}
