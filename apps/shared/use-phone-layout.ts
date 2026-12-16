import { useSyncExternalStore } from "react";

/** Keep the JS layouts in step with the wallet's phone styles, including on rotation. */
export const PHONE_QUERY = "(max-width: 760px)";
function layout(query: string) {
  const media = globalThis.matchMedia?.(query);
  const subscribe = (changed: () => void) => {
    media?.addEventListener("change", changed);
    return () => media?.removeEventListener("change", changed);
  };
  return function useLayout() {
    return useSyncExternalStore(
      subscribe,
      () => media?.matches ?? false,
      () => false,
    );
  };
}

export const usePhoneLayout = layout(PHONE_QUERY);
/** A full sidebar fits beside the main content at this breakpoint. */
export const useSidebarLayout = layout("(min-width: 1021px)");
/** Keep the same content when a phone rotates to the wider toolbar. */
export const useMobileLayout = layout(`${PHONE_QUERY}, (pointer: coarse)`);
/** The shell dock takes over the page up to 1020px, including a rotated iPhone. */
export const usePhonePage = layout(
  `${PHONE_QUERY}, (max-width: 1020px) and (pointer: coarse)`,
);
