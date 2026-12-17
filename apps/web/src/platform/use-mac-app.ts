import { useEffect, useState } from "react";
import { BOOT_OPEN_MS } from "../boot-hold";

// The host stays the same when changing networks or entering the sandbox.
let hostIsMac: boolean | undefined;

/** iPads can identify as a Mac in WebKit. Only the native host knows the platform. */
export function useMacApp() {
  const [mac, setMac] = useState<boolean | undefined>(
    import.meta.env.VITE_SHELL === "app" ? hostIsMac : false,
  );
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app" || mac !== undefined) return;
    let live = true;
    // A missing bridge must not trap the app behind its launch screen.
    const fallback = window.setTimeout(() => setMac(false), BOOT_OPEN_MS);
    void import("./native")
      .then((native) => native.nativeInfo())
      .then(
        (info) => {
          document.documentElement.dataset.nativeOs = info.os;
          hostIsMac = info.os === "macos";
          if (live) setMac(hostIsMac);
        },
        () => {
          if (live) setMac(false);
        },
      );
    return () => {
      live = false;
      window.clearTimeout(fallback);
    };
  }, [mac]);
  return mac;
}
