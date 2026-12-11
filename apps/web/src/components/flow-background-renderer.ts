import type { FlowOptions, FlowRenderer } from "./flow-renderer";
import { waveLog } from "./wave-log";

/** Keep wave frames independent of account synchronization and React work. */
export async function createBackgroundRenderer(
  canvas: HTMLCanvasElement,
  phase: number,
  signal: AbortSignal,
  options: FlowOptions,
  /** Called once if the wave stops after it started (a lost graphics device, a worker error). */
  onFailed: () => void = () => {},
): Promise<FlowRenderer | undefined> {
  if (signal.aborted) return;
  // Decoration must never compete with signing, typing or account recovery.
  // Unsupported browsers retain the existing CSS gradient.
  const fallback = async () => undefined;
  if (
    typeof Worker !== "function" ||
    typeof canvas.transferControlToOffscreen !== "function"
  ) {
    waveLog("no module worker or OffscreenCanvas: keeping the gradient");
    return fallback();
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL("./flow-worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error) {
    waveLog("worker did not start", error);
    return fallback();
  }
  let destroyed = false;
  let transferred = false;
  let available!: (supported: boolean) => void;
  const supported = new Promise<boolean>((resolve) => {
    available = resolve;
  });
  // A busy main thread (an account opening, the prover loading) can delay the worker's answer:
  // a late answer is retried by the caller, unlike a browser without WebGPU, which answers "no".
  const timeout = setTimeout(() => {
    waveLog("worker did not answer within 8 s");
    available(false);
  }, 8000);
  const observer = new ResizeObserver(([entry]) => {
    if (!destroyed)
      worker.postMessage({
        type: "resize",
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      });
  });
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(timeout);
    available(false);
    observer.disconnect();
    worker.terminate();
    delete canvas.dataset.ready;
    signal.removeEventListener("abort", destroy);
  };
  signal.addEventListener("abort", destroy, { once: true });
  worker.onmessage = ({ data }) => {
    if (destroyed) return;
    if (data.type === "available") {
      waveLog(
        "worker answered: WebGPU",
        data.available ? "available" : "unavailable",
      );
      if (data.available !== true) canvas.dataset.flow = "unsupported";
      available(data.available === true);
    }
    if (data.type === "ready") {
      waveLog("drawing");
      canvas.dataset.ready = "true";
    }
    if (data.type === "log") waveLog(...(data.parts as unknown[]));
    if (data.type === "failed") {
      waveLog("stopped:", data.reason ?? "unknown reason");
      const started = transferred;
      destroy();
      if (started) onFailed();
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    waveLog("worker error:", event.message);
    const started = transferred;
    destroy();
    if (started) onFailed();
  };
  const canRender = await supported;
  clearTimeout(timeout);
  if (!canRender || destroyed || signal.aborted) {
    if (!signal.aborted) waveLog("not starting this time");
    destroy();
    return fallback();
  }
  try {
    const { width, height } = canvas.getBoundingClientRect();
    const offscreen = canvas.transferControlToOffscreen();
    transferred = true;
    waveLog("starting", Math.round(width), "×", Math.round(height));
    worker.postMessage(
      { type: "init", canvas: offscreen, phase, options, width, height },
      [offscreen],
    );
    observer.observe(canvas);
    return {
      setActive(active) {
        if (!destroyed) worker.postMessage({ type: "active", active });
      },
      setTheme(theme) {
        if (!destroyed) worker.postMessage({ type: "theme", theme });
      },
      destroy,
    };
  } catch (error) {
    destroy();
    throw error;
  }
}
