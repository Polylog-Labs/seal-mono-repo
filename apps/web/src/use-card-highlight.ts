import { useEffect, useRef } from "react";
import { mountPointerHighlight } from "../../shared/pointer-highlight";

/** Decorative edge lighting stays outside the form's React render cycle. */
export function useCardHighlight<T extends HTMLElement>(
  active: boolean,
  touch = false,
) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const host = ref.current;
    if (!active || !host) return;
    return mountPointerHighlight(host, document.documentElement, 600, touch);
  }, [active, touch]);
  return ref;
}
