import { memo, useEffect, useRef, useState } from "react";
import type { FlowRenderer } from "./flow-renderer";
import { waveLog } from "./wave-log";

/** A wave that stopped after it started gets a new canvas this many times. */
const RESTARTS = 3;

/** Decoration loads independently of the card's financial data and first paint. */
export const FlowingBackground = memo(function FlowingBackground({
  variant = "account",
}: {
  variant?: "account" | "pool" | "illustration";
}) {
  // A canvas hands its drawing to the worker once, so a wave that stopped (a lost graphics
  // device, after sleep or a GPU switch) restarts on a new canvas.
  const [restarts, setRestarts] = useState(0);
  return (
    <FlowCanvas
      key={restarts}
      variant={variant}
      onFailed={
        restarts < RESTARTS ? () => setRestarts((n) => n + 1) : undefined
      }
    />
  );
});

function FlowCanvas({
  variant,
  onFailed,
}: {
  variant: "account" | "pool" | "illustration";
  onFailed?: () => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const failedRef = useRef(onFailed);
  failedRef.current = onFailed;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    if (!navigator.gpu) {
      waveLog(variant, "no WebGPU in this browser: keeping the gradient");
      return;
    }

    const controller = new AbortController();
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let starting = false;
    let failed = false;
    /** Attempts that ended without a renderer and without a "no" from the browser. */
    let attempts = 0;
    let idle: number | undefined;
    let timer: number | undefined;
    let renderer: FlowRenderer | undefined;
    // Side panels dock beside the card, not over it, so an open one doesn't pause the wave.
    const active = () => visible && !document.hidden && !motion.matches;

    const cancel = () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
      idle = timer = undefined;
    };
    const start = async () => {
      idle = timer = undefined;
      if (controller.signal.aborted || !active()) return;
      starting = true;
      try {
        const { createBackgroundRenderer } = await import(
          "./flow-background-renderer"
        );
        waveLog(variant, "try", attempts + 1);
        if (controller.signal.aborted || !active()) return;
        const phase =
          variant === "pool" ? 1.8 : variant === "illustration" ? 3.6 : 0;
        renderer = await createBackgroundRenderer(
          canvas,
          phase,
          controller.signal,
          {
            animated: variant !== "illustration",
            speed: 1.25,
          },
          () => {
            renderer = undefined;
            failed = true;
            const restart = failedRef.current;
            if (restart) {
              waveLog(variant, "restarting on a new canvas");
              restart();
            } else waveLog(variant, "stopped too often: keeping the gradient");
          },
        );
        renderer?.setActive(active());
        if (!renderer && !controller.signal.aborted) {
          // The worker answered late, or not at all, while the page was busy: try again later,
          // a few times. A browser that answered "no WebGPU" keeps the CSS gradient.
          attempts += 1;
          if (canvas.dataset.flow === "unsupported" || attempts >= 4)
            failed = true;
          else timer = window.setTimeout(update, 5000 * attempts);
        }
      } catch (error) {
        // A failed download, adapter or pipeline leaves the CSS gradient intact.
        waveLog(variant, "could not start:", error);
        failed = true;
      } finally {
        starting = false;
      }
    };
    const update = () => {
      if (timer !== undefined && !starting && !renderer) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      renderer?.setActive(active());
      waveLog(
        variant,
        active()
          ? "on screen"
          : `paused (${[!visible && "off screen", document.hidden && "tab hidden", motion.matches && "reduced motion"].filter(Boolean).join(", ")})`,
      );
      if (!active()) {
        cancel();
      } else if (
        !renderer &&
        !starting &&
        !failed &&
        idle === undefined &&
        timer === undefined
      ) {
        if (typeof window.requestIdleCallback === "function") {
          idle = window.requestIdleCallback(() => void start(), {
            timeout: 1500,
          });
        } else {
          timer = window.setTimeout(() => void start(), 200);
        }
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(canvas);
    motion.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);

    return () => {
      controller.abort();
      cancel();
      observer.disconnect();
      motion.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      renderer?.destroy();
    };
  }, [variant]);

  return <canvas ref={ref} className="balance-flow" aria-hidden="true" />;
}
