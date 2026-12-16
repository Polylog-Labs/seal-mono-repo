import type { FlowRenderer } from "../web/src/components/flow-renderer";
import { mountParticles } from "./hero-particles";

/** Load the small shared shader after first paint, independently of hero content. */
export function mountHeroBackground(canvas: HTMLCanvasElement | null) {
  if (!canvas || !navigator.gpu) return () => {};

  const controller = new AbortController();
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let visible = false;
  let pageActive = true;
  let starting = false;
  let failed = false;
  let idle: number | undefined;
  let timer: number | undefined;
  let renderer: FlowRenderer | undefined;
  let particles: ReturnType<typeof mountParticles>;
  const active = () =>
    visible && pageActive && !document.hidden && !motion.matches;
  const updateTheme = () =>
    renderer?.setTheme(
      document.documentElement.dataset.theme === "light" ? "light" : "dark",
    );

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
      const { createFlowRenderer } = await import(
        "../web/src/components/flow-renderer"
      );
      if (controller.signal.aborted || !active()) return;
      renderer = await createFlowRenderer(canvas, 1.8, controller.signal, {
        palette: "hero",
      });
      if (!renderer || controller.signal.aborted) return;
      particles = mountParticles(canvas, controller.signal);
      particles?.(active());
      updateTheme();
      renderer.setActive(active());
    } catch {
      // Unsupported graphics or a failed download leaves the CSS gradient visible.
      failed = true;
    } finally {
      starting = false;
    }
  };
  const update = () => {
    renderer?.setActive(active());
    particles?.(active());
    if (!active()) cancel();
    else if (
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
      } else timer = window.setTimeout(() => void start(), 200);
    }
  };
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  });
  const hide = () => {
    pageActive = false;
    update();
  };
  const show = () => {
    pageActive = true;
    update();
  };
  observer.observe(canvas);
  const themeObserver = new MutationObserver(updateTheme);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  motion.addEventListener("change", update);
  document.addEventListener("visibilitychange", update);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);

  return () => {
    controller.abort();
    cancel();
    observer.disconnect();
    themeObserver.disconnect();
    motion.removeEventListener("change", update);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", show);
    renderer?.destroy();
  };
}
