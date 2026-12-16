import { useEffect } from "react";

let revealed = false;

/** A late device check must never interrupt someone already using the app. */
export const awaitingFirstFrame = () => !revealed;

/** Mount with the first usable surface, including startup errors. The Mac
 * window is initially hidden and the iOS scene still shows its launch art.
 * Give WebKit a paint between layout and reveal. Offscreen Mac windows can
 * suspend animation frames, so don't depend on a frame or a font arriving. */
export function FirstFrame() {
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app" || revealed) return;
    let cancelled = false;
    let frame = 0;
    const show = () => {
      if (cancelled || revealed) return;
      revealed = true;
      window.clearTimeout(deadline);
      void import("./native")
        .then((native) => native.firstFrame())
        .catch(() => {
          // Each native host also has a bounded fallback if IPC isn't available.
        });
    };
    const deadline = window.setTimeout(show, 240);
    void document.fonts.ready.then(() => {
      if (cancelled || revealed) return;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(show);
      });
    });
    return () => {
      cancelled = true;
      window.clearTimeout(deadline);
      cancelAnimationFrame(frame);
    };
  }, []);
  return null;
}
