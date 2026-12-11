import {
  createCanvasFlowRenderer,
  type CanvasFlowRenderer,
  type FlowOptions,
} from "./flow-renderer";

// Only public decoration and dimensions cross this boundary. No account data.
let renderer: CanvasFlowRenderer | undefined;
let active = false;
let size = { width: 1, height: 1 };
let theme: "light" | "dark" = "dark";
const controller = new AbortController();
self.postMessage({
  type: "available",
  available: Boolean(
    navigator.gpu && typeof requestAnimationFrame === "function",
  ),
});
type Message =
  | {
      type: "init";
      canvas: OffscreenCanvas;
      phase: number;
      options: FlowOptions;
      width: number;
      height: number;
    }
  | { type: "resize"; width: number; height: number }
  | { type: "active"; active: boolean }
  | { type: "theme"; theme: "light" | "dark" };

self.onmessage = async ({ data }: MessageEvent<Message>) => {
  if (data.type === "active") {
    active = data.active;
    renderer?.setActive(active);
  } else if (data.type === "theme") {
    theme = data.theme;
    renderer?.setTheme(theme);
  } else if (data.type === "resize") {
    size = data;
    renderer?.resize(size.width, size.height);
  } else if (data.type === "init") {
    size = data;
    try {
      renderer = await createCanvasFlowRenderer(
        data.canvas,
        data.phase,
        controller.signal,
        data.options,
        (ready, reason) =>
          self.postMessage(
            ready ? { type: "ready" } : { type: "failed", reason },
          ),
      );
      renderer?.resize(size.width, size.height);
      renderer?.setTheme(theme);
      renderer?.setActive(active);
    } catch (error) {
      controller.abort();
      self.postMessage({ type: "failed", reason: String(error) });
    }
  }
};
