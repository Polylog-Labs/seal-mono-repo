import { useEffect } from "react";
import { PHONE_QUERY } from "../../../shared/use-phone-layout";

const LIMIT = 14;

/** The webview suppresses native overscroll for pull-to-refresh. Give just the
 * Overview content a little travel at its lower edge. Leave scrolling, the
 * toolbar, the tab bar and floating notices in their native positions. */
export function useBottomBounce() {
  useEffect(() => {
    const main = document.getElementById("main-content");
    if (!main) return;
    const enabled = window.matchMedia(
      PHONE_QUERY + " and (prefers-reduced-motion: no-preference)",
    );
    const root = document.documentElement;
    let gesture: { x: number; y: number; lastY: number } | undefined;
    let momentumUntil = 0;
    let distance = 0;
    let animation: Animation | undefined;

    const atEnd = () =>
      window.scrollY > 0 &&
      window.scrollY + window.innerHeight >= root.scrollHeight - 1;
    const reset = () => {
      gesture = undefined;
      momentumUntil = 0;
      distance = 0;
      animation?.cancel();
      main.style.removeProperty("translate");
    };
    const start = (event: TouchEvent) => {
      reset();
      if (
        !enabled.matches ||
        event.touches.length !== 1 ||
        root.dataset.keyboard === "open"
      )
        return;
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !main.contains(target) ||
        target.closest(
          "dialog, [role=dialog], .dock-panel, input, textarea, select, .orders-table",
        )
      )
        return;
      const { clientX: x, clientY: y } = event.touches[0];
      gesture = { x, y, lastY: y };
    };
    const move = (event: TouchEvent) => {
      if (!gesture) return;
      if (event.touches.length !== 1 || root.dataset.pull) return reset();
      const { clientX, clientY } = event.touches[0];
      if (
        Math.abs(clientX - gesture.x) >
        Math.max(8, Math.abs(clientY - gesture.y))
      )
        return reset();
      const delta = gesture.lastY - clientY;
      gesture.lastY = clientY;
      if (!atEnd() && !distance) return;
      distance = Math.max(0, distance + delta);
      const offset = (LIMIT * distance) / (distance + 54);
      if (offset) main.style.translate = `0 -${offset}px`;
      else main.style.removeProperty("translate");
    };
    const finish = () => {
      if (!gesture) return;
      if (distance > 0) {
        const from = main.style.translate;
        reset();
        animation = main.animate([{ translate: from }, { translate: "0 0" }], {
          duration: 270,
          easing: "cubic-bezier(.22, .9, .32, 1.25)",
        });
      } else {
        // A flick may reach the edge after the finger has lifted. A tap
        // followed by a programmatic scroll must never trigger this.
        if (gesture.y - gesture.lastY > 20 && !atEnd())
          momentumUntil = performance.now() + 600;
        gesture = undefined;
      }
    };
    const scroll = () => {
      if (!momentumUntil || performance.now() > momentumUntil || !atEnd())
        return;
      momentumUntil = 0;
      animation = main.animate(
        [
          { translate: "0 0" },
          { translate: "0 -8px", offset: 0.32 },
          { translate: "0 0" },
        ],
        { duration: 290, easing: "ease-out" },
      );
    };
    const abort = new AbortController();
    const options = { passive: true, signal: abort.signal };
    window.addEventListener("touchstart", start, options);
    window.addEventListener("touchmove", move, options);
    window.addEventListener("touchend", finish, options);
    window.addEventListener("touchcancel", reset, options);
    window.addEventListener("scroll", scroll, options);
    enabled.addEventListener("change", reset, options);
    return () => {
      abort.abort();
      reset();
    };
  }, []);
}
