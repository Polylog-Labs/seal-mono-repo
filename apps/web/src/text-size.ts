/** WebKit exposes Dynamic Type through its system text styles. Measure one em
 * outside the app so enlarging the content never changes the measurement. */
export function followTextSize() {
  if (
    !matchMedia("(any-pointer: coarse)").matches ||
    !CSS.supports("font", "-apple-system-body")
  )
    return;

  const probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  probe.className = "system-text-size";
  document.body.append(probe);
  const root = document.documentElement;
  const update = () => {
    // 17 points is the standard body size, 23 the last regular size.
    const size = probe.offsetWidth;
    if (!size) return;
    if (size <= 17) {
      delete root.dataset.textSize;
      root.style.removeProperty("--reading-size");
      return;
    }
    root.dataset.textSize = size > 23 ? "accessibility" : "large";
    root.style.setProperty(
      "--reading-size",
      Math.min(200, Math.round((size * 100) / 17)) + "%",
    );
  };
  update();
  new ResizeObserver(update).observe(probe);
}
