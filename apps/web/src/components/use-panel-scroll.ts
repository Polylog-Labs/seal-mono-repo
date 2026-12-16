import { useLayoutEffect, type RefObject } from "react";
import { isTopModal } from "../modal-state";

/**
 * A review can replace the contents of an existing panel. Reveal the new step
 * without re-registering the panel or losing the form's original focus target.
 */
export function usePanelScroll(
  ref: RefObject<HTMLElement | null>,
  dock: HTMLElement | null,
  active: boolean,
  phone: boolean,
  title: string,
) {
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!active || !panel) return;
    if (dock && (phone || getComputedStyle(dock).position === "fixed")) {
      // A full-page dock owns its scroll. Leave the Overview underneath alone.
      const before = dock.scrollTop;
      dock.scrollTop = 0;
      return () => {
        dock.scrollTop = before;
      };
    }
    const reveal = requestAnimationFrame(() => {
      if (!panel.isConnected || !isTopModal(panel)) return;
      const top = panel.getBoundingClientRect().top;
      const nav =
        document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0;
      if (top < nav || top > innerHeight - 120) {
        window.scrollTo({
          top: Math.max(0, scrollY + top - nav - 16),
          behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "instant"
            : "smooth",
        });
      }
    });
    return () => cancelAnimationFrame(reveal);
  }, [active, dock, phone, ref, title]);
}
