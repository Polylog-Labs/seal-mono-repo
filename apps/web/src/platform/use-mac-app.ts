import { useEffect, useState } from "react";

/** iPads can identify as a Mac in WebKit. Only the native host knows the platform. */
export function useMacApp() {
  const [mac, setMac] = useState(false);
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app") return;
    let live = true;
    void import("./native")
      .then((native) => native.nativeInfo())
      .then(
        (info) => {
          if (live) setMac(info.os === "macos");
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, []);
  return mac;
}
