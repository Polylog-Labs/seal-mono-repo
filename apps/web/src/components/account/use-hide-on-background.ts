import { useEffect } from "react";

/** Returning to the app or restoring a browser tab must not reveal a secret. */
export function useHideOnBackground(hide: () => void) {
  useEffect(() => {
    const check = () => {
      if (document.hidden) hide();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", hide);
    };
  }, [hide]);
}
