import { useLayoutEffect, type RefObject } from "react";

const DURATION = 260;
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * While `active`, a panel whose content changes size glides to its new height instead of jumping
 * (as the landing page's action card does). The panel keeps `height: auto`: its children are
 * watched, and each change plays a short height animation from the old size to the new one, so no
 * wrapper element (and no CSS that targets the panel's children) is touched. Reduced motion: none.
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
      if (Math.abs(to - from) < 1 || still.matches || !element.animate) return;
      animation = element.animate(
        [{ height: `${from}px` }, { height: `${to}px` }],
        { duration: DURATION, easing: EASING },
      );
      animation.onfinish = () => {
        animation = undefined;
      };
    };
    const observer = new ResizeObserver(resize);
    const watch = () => {
      observer.disconnect();
      for (const child of element.children) observer.observe(child);
    };
    watch();
    // Children come and go (a header's subtitle, a footer): watch the new ones too.
    const children = new MutationObserver(() => {
      watch();
      resize();
    });
    children.observe(element, { childList: true });
    return () => {
      observer.disconnect();
      children.disconnect();
      animation?.cancel();
    };
  }, [active, target, host]);
}
