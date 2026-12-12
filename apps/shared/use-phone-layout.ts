import { useSyncExternalStore } from "react";

/** Keep the JS layouts in step with the wallet's phone styles, including on rotation. */
export const PHONE_QUERY = "(max-width: 760px)";
const phone = globalThis.matchMedia?.(PHONE_QUERY);

function subscribe(changed: () => void) {
  phone?.addEventListener("change", changed);
  return () => phone?.removeEventListener("change", changed);
}

export function usePhoneLayout() {
  return useSyncExternalStore(
    subscribe,
    () => phone?.matches ?? false,
    () => false,
  );
}
