import { PHONE_QUERY } from "../../../shared/use-phone-layout";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { t } from "../../../shared/i18n/core";
import { useBottomBounce } from "./use-bottom-bounce";
import "./pull-to-refresh.css";

/** How far the page moves down (after resistance) for the ring to close. */
const THRESHOLD = 116;
/** Sixteenths of the ring. Keep the first one silent so a small tug
 * feels like scrolling, then give fourteen rising taps and a firm finish. */
const IMPACTS = [
  0, 0.24, 0.29, 0.34, 0.39, 0.44, 0.48, 0.52, 0.56, 0.6, 0.64, 0.68, 0.72,
  0.76, 0.8, 1,
];
/** Where the page rests, the seal spinning, while the account syncs. */
const REST = 76;
/** The finger travels twice as far as the page: a pull, not a scroll. */
const RESISTANCE = 0.5;
/** The ring spins at least this long, closed, however quick the sync. */
const MIN_SPIN = 600;
/** A pull that ends short eases back this long. */
const SETTLE = 220;

/** Pull down on Overview to sync in place without reloading the wallet. */
export function PullToRefresh({
  onRefresh,
}: {
  onRefresh: () => Promise<unknown>;
}) {
  useBottomBounce();
  const [pull, setPull] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [ready, setReady] = useState(false);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  useEffect(() => {
    const phone = window.matchMedia(PHONE_QUERY);
    const root = document.documentElement;
    let start: { x: number; y: number } | undefined;
    let vertical: boolean | undefined;
    // Dismissing the ring must not cancel a refresh or start a second one.
    let refreshing = false;
    let showingRing = false;
    let swipeY: number | undefined;
    let disposed = false;
    let armed = false;
    let furthest = 0;
    // Resolve the bridge before the gesture. Never queue up missed bumps to
    // play after a fast swipe, a pause, or a cancellation.
    let impact: ((intensity: number) => Promise<void>) | undefined;
    if (import.meta.env.VITE_SHELL === "app") {
      void import("../platform/native")
        .then(async (native) => {
          if ((await native.nativeInfo()).os === "ios" && !disposed)
            impact = native.refreshFeedback;
        })
        .catch(() => {});
    }
    const tick = (distance: number) => {
      const step = Math.floor(
        Math.min(1, distance / THRESHOLD) * IMPACTS.length,
      );
      if (step <= furthest) return;
      furthest = step;
      const intensity = IMPACTS[step - 1];
      if (!intensity) return;
      if (impact) void impact(intensity).catch(() => {});
      else if (import.meta.env.VITE_SHELL !== "app" && step === IMPACTS.length)
        navigator.vibrate?.(10);
    };
    const arm = (on: boolean) => {
      if (on === armed) return;
      armed = on;
      setReady(on);
    };
    // "drag" follows the finger exactly; "settle" eases to where the page rests.
    const show = (distance: number, mode: "drag" | "settle" = "drag") => {
      clearTimeout(settle.current);
      root.dataset.pull = mode;
      root.style.setProperty("--pull-offset", `${distance}px`);
      setPull(distance);
    };
    const close = () => {
      root.dataset.pull = "settle";
      root.style.setProperty("--pull-offset", "0px");
      setPull(0);
      settle.current = setTimeout(() => delete root.dataset.pull, SETTLE);
    };
    const dismiss = () => {
      if (!showingRing) return;
      showingRing = false;
      swipeY = undefined;
      setSyncing(false);
      close();
    };
    const scroll = () => {
      if (window.scrollY > 0) dismiss();
    };
    const sync = () => {
      refreshing = true;
      showingRing = true;
      setSyncing(true);
      // Held open at the seal's size while the account syncs, then the page settles back.
      show(REST, "settle");
      void Promise.all([
        Promise.resolve()
          .then(() => refresh.current())
          .catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, MIN_SPIN)),
      ]).then(() => {
        if (disposed) return;
        refreshing = false;
        dismiss();
      });
    };
    const release = () => {
      swipeY = undefined;
      if (!start) return;
      const go = armed;
      start = undefined;
      vertical = undefined;
      furthest = 0;
      arm(false);
      if (go) sync();
      else if (root.dataset.pull === "drag") close();
    };
    const cancel = () => {
      arm(false);
      release();
    };
    const down = (event: TouchEvent) => {
      if (event.touches.length !== 1) return cancel();
      if (!phone.matches) return;
      if (refreshing) {
        if (showingRing) swipeY = event.touches[0].clientY;
        return;
      }
      if (window.scrollY > 0 || root.dataset.keyboard === "open") return;
      const target = event.target as Element | null;
      // A dialog, a field or a sideways row has its own gestures.
      if (
        target?.closest(
          "dialog, [role=dialog], .dock-panel, input, textarea, select, .quick-actions, .payment-toast",
        )
      )
        return;
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    };
    const move = (event: TouchEvent) => {
      // A short page may have no scroll range. Follow an upward swipe there
      // too, without intercepting the native scroll gesture.
      if (swipeY !== undefined && event.touches.length === 1) {
        const y = event.touches[0].clientY;
        swipeY = Math.max(swipeY, y);
        if (swipeY - y > 6) dismiss();
        return;
      }
      if (!start) return;
      if (event.touches.length !== 1 || !phone.matches) return cancel();
      const dx = event.touches[0].clientX - start.x;
      const dy = event.touches[0].clientY - start.y;
      // The first few pixels decide: a sideways swipe is never a pull.
      if (vertical === undefined && Math.hypot(dx, dy) > 6)
        vertical = Math.abs(dy) > Math.abs(dx);
      if (!vertical) return;
      if (dy <= 0 || window.scrollY > 0) return cancel();
      // The pull has the gesture: easing back up shrinks it instead of scrolling the page.
      if (event.cancelable) event.preventDefault();
      // Past the ring's close, the page gives a little more, then stops.
      const pulled = dy * RESISTANCE;
      const distance =
        pulled <= THRESHOLD
          ? pulled
          : Math.min(THRESHOLD * 1.25, THRESHOLD + (pulled - THRESHOLD) * 0.4);
      show(distance);
      arm(distance >= THRESHOLD);
      tick(distance);
    };
    window.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("touchstart", down, { passive: true });
    // Not passive: a pull under way keeps the page from scrolling (above).
    window.addEventListener("touchmove", move, { passive: false });
    window.addEventListener("touchend", release);
    window.addEventListener("touchcancel", cancel);
    return () => {
      disposed = true;
      window.removeEventListener("scroll", scroll);
      window.removeEventListener("touchstart", down);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", cancel);
      clearTimeout(settle.current);
      delete root.dataset.pull;
      root.style.removeProperty("--pull-offset");
    };
  }, []);
  const progress = syncing ? 1 : Math.min(1, pull / THRESHOLD);
  return (
    <div
      className={`pull-refresh${syncing ? " is-syncing" : ready ? " is-ready" : ""}`}
      style={{ "--pull-progress": progress } as CSSProperties}
      aria-hidden={!syncing}
    >
      <span className="pull-refresh-seal">
        <svg className="pull-refresh-ring" viewBox="0 0 52 52">
          <circle className="pull-refresh-track" cx="26" cy="26" r="24" />
          <circle
            className="pull-refresh-fill"
            cx="26"
            cy="26"
            r="24"
            pathLength={100}
            strokeDasharray="100"
            strokeDashoffset={100 - progress * 100}
          />
        </svg>
        <img src="/seal-brand-small.webp" alt="" width="30" height="30" />
      </span>
      <span className="visually-hidden" role="status">
        {syncing ? t("Syncing private balances…") : ""}
      </span>
    </div>
  );
}
