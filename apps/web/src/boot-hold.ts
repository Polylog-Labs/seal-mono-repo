import { useEffect, useState } from "react";

/**
 * Once the account is open, how long the boot screen waits for the Overview's sections to have
 * what they show. Saved figures are there at once; this bounds what only the network brings (a
 * first price, a vault rate, a sync for an account with nothing saved). Past it, the page appears
 * with each section's own loading state: a slow node never keeps anyone on a full-screen loader.
 */
export const BOOT_HOLD_MS = 2_000;
/** How long the boot screen waits for the saved account to open at all (device storage that
 * doesn't answer). */
export const BOOT_OPEN_MS = 3_000;

/**
 * Whether the boot screen still covers the page. Held from the start when `start` says the
 * Overview is loading; released for good when every section can paint
 * (`ready`, so they all appear in the same frame), when there is nothing to wait for (`show`: the
 * account didn't open, an error, another page), or at the time bound.
 */
export function useBootHold(
  start: () => boolean,
  {
    open,
    ready,
    show,
  }: {
    /** The account is open: the bound is now BOOT_HOLD_MS from here. */
    open: boolean;
    ready: boolean;
    show: boolean;
  },
) {
  const [held, setHeld] = useState(start);
  const done = held && (ready || show);
  useEffect(() => {
    if (done) setHeld(false);
  }, [done]);
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(
      () => setHeld(false),
      open ? BOOT_HOLD_MS : BOOT_OPEN_MS,
    );
    return () => clearTimeout(timer);
  }, [held, open]);
  return held && !done;
}
