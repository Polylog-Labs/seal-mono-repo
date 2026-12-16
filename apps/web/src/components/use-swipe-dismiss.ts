import { useRef, type TouchEvent } from "react";

type Gesture = TouchEvent<HTMLElement>;

/** Commit only to a deliberate sideways swipe. Leave vertical scrolling,
 * pinching and taps to the browser, including when a gesture starts here. */
export function useSwipeDismiss(dismiss: () => void) {
  const start = useRef<{ x: number; y: number } | null>(null);

  const reset = (event: Gesture) => {
    start.current = null;
    event.currentTarget.style.removeProperty("translate");
  };
  return {
    onTouchStart(event: Gesture) {
      reset(event);
      if (event.touches.length !== 1) return;
      const point = event.touches[0];
      start.current = { x: point.clientX, y: point.clientY };
    },
    onTouchMove(event: Gesture) {
      const from = start.current;
      if (!from) return;
      if (event.touches.length !== 1) return reset(event);
      const point = event.touches[0];
      const dx = point.clientX - from.x;
      const dy = point.clientY - from.y;
      if (Math.abs(dy) > Math.max(8, Math.abs(dx))) return reset(event);
      if (Math.abs(dx) > 6) event.currentTarget.style.translate = dx + "px";
    },
    onTouchEnd(event: Gesture) {
      const from = start.current;
      reset(event);
      const point = event.changedTouches[0];
      if (!from || !point) return;
      const dx = Math.abs(point.clientX - from.x);
      if (dx >= 52 && dx > Math.abs(point.clientY - from.y) * 1.4) {
        if (event.cancelable) event.preventDefault();
        dismiss();
      }
    },
    onTouchCancel: reset,
  };
}
