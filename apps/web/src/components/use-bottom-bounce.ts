import { useEffect } from "react";
import { PHONE_QUERY } from "../../../shared/use-phone-layout";

/** UIKit's rubber band: the page follows at about half the finger's speed, then ever less. */
const PULL = 0.55;
/** The furthest the page could stretch, as a share of the screen's height. */
const REACH = 0.4;
/** A flick that runs into the edge carries on this far at most. */
const FLICK_LIMIT = 56;
const FLICK_MS = 16;
const FLOATING = ".account-sync-notice, .storage-reminder, .toast";

/** The webview suppresses native overscroll for pull-to-refresh. Let every page stretch past
 * its lower edge as a native one does, and spring back. Leave scrolling, the toolbar and the
 * tab bar in their native positions. */
export function useBottomBounce(active: boolean) {
  useEffect(() => {
    const main = document.getElementById("main-content");
    if (!active || !main) return;
    const enabled = window.matchMedia(
      PHONE_QUERY + " and (prefers-reduced-motion: no-preference)",
    );
    const root = document.documentElement;
    let gesture: { x: number; y: number; lastY: number } | undefined;
    let momentumUntil = 0;
    let distance = 0;
    let animation: Animation | undefined;
    let last = { y: window.scrollY, at: performance.now() };
    let speed = 0;

    // A page shorter than the screen is always at its end.
    const atEnd = () =>
      window.scrollY + window.innerHeight >= root.scrollHeight - 1;
    const reset = () => {
      gesture = undefined;
      momentumUntil = 0;
      distance = 0;
      animation?.cancel();
      main.style.removeProperty("translate");
    };
    /** Whether something under the finger scrolls or drags on its own. */
    const ownGesture = (target: Element) => {
      for (
        let at: Element | null = target;
        at && at !== main;
        at = at.parentElement
      ) {
        const style = getComputedStyle(at);
        if (style.touchAction === "none") return true;
        if (
          /auto|scroll/.test(style.overflowY) &&
          at.scrollHeight > at.clientHeight + 1
        )
          return true;
      }
      return false;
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
        ) ||
        ownGesture(target) ||
        // Moving the page would carry a floating notice inside it along.
        main.querySelector(FLOATING)
      )
        return;
      const { clientX: x, clientY: y } = event.touches[0];
      gesture = { x, y, lastY: y };
    };
    const move = (event: TouchEvent) => {
      if (!gesture) return;
      if (event.touches.length !== 1 || root.dataset.pull) return reset();
      const { clientX, clientY } = event.touches[0];
      // Only the gesture's start decides: a stretched page doesn't let go for a sideways drift.
      if (
        !distance &&
        Math.abs(clientX - gesture.x) >
          Math.max(8, Math.abs(clientY - gesture.y))
      )
        return reset();
      const delta = gesture.lastY - clientY;
      gesture.lastY = clientY;
      if (!atEnd() && !distance) return;
      distance = Math.max(0, distance + delta);
      const reach = window.innerHeight * REACH;
      const offset = (reach * distance * PULL) / (distance * PULL + reach);
      if (offset) main.style.translate = `0 -${offset}px`;
      else main.style.removeProperty("translate");
    };
    const finish = () => {
      if (!gesture) return;
      if (distance > 0) {
        const from = main.style.translate;
        reset();
        animation = main.animate([{ translate: from }, { translate: "0 0" }], {
          duration: 480,
          easing: "cubic-bezier(.2, .85, .25, 1)",
        });
      } else {
        // A flick may reach the edge after the finger has lifted. A tap
        // followed by a programmatic scroll must never trigger this.
        if (gesture.y - gesture.lastY > 20 && !atEnd())
          momentumUntil = performance.now() + 1500;
        gesture = undefined;
      }
    };
    const scroll = () => {
      const now = performance.now();
      if (now > last.at)
        speed = (window.scrollY - last.y) / Math.max(8, now - last.at);
      last = { y: window.scrollY, at: now };
      if (!momentumUntil || now > momentumUntil || !atEnd()) return;
      momentumUntil = 0;
      const travel = Math.min(FLICK_LIMIT, Math.max(10, speed * FLICK_MS));
      animation = main.animate(
        [
          { translate: "0 0", easing: "cubic-bezier(.15, .7, .4, 1)" },
          {
            translate: `0 -${travel}px`,
            offset: 0.3,
            easing: "cubic-bezier(.3, 0, .2, 1)",
          },
          { translate: "0 0" },
        ],
        { duration: 520 },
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
  }, [active]);
}
