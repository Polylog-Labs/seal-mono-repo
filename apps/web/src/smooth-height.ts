import { useLayoutEffect, type RefObject } from "react";

const DURATION = 260;
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * While `active`, a panel whose content changes size glides to its new height instead of jumping
 * (as the landing page's action card does). Animate content changes before the browser measures
 * the panel for its dock. Changing height inside a resize callback would notify the dock about
 * its own resize and could leave the buttons clipped. Keep height automatic between changes.
 */
export function useSmoothHeight(
  target: RefObject<HTMLElement | null>,
  active: boolean,
  /** Changes when the element itself is replaced (a portal moving to its dock): re-attach. */
  host?: unknown,
) {
  useLayoutEffect(() => {
    const element = target.current;
    if (!active || !element || typeof ResizeObserver === "undefined") return;
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    let last = element.getBoundingClientRect().height;
    let animation: Animation | undefined;
    const resize = () => {
      // Mid-glide, start from where it is now.
      const from = animation ? element.getBoundingClientRect().height : last;
      animation?.cancel();
      animation = undefined;
      const to = element.getBoundingClientRect().height;
      last = to;
      if (
        !from ||
        !to ||
        Math.abs(to - from) < 1 ||
        still.matches ||
        !element.animate
      )
        return;
      animation = element.animate(
        [{ height: `${from}px` }, { height: `${to}px` }],
        { duration: DURATION, easing: EASING },
      );
      animation.onfinish = () => {
        animation = undefined;
      };
    };
    // A window resize or a font loading changes the starting height, too.
    // Observe the panel read-only, including when its content wraps.
    const observer = new ResizeObserver(() => {
      if (!animation) last = element.getBoundingClientRect().height;
    });
    observer.observe(element);
    const children = new MutationObserver(resize);
    children.observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    still.addEventListener("change", resize);
    return () => {
      still.removeEventListener("change", resize);
      observer.disconnect();
      children.disconnect();
      animation?.cancel();
    };
  }, [active, target, host]);
}
