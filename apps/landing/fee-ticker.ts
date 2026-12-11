/**
 * The protocol fee figures tick down from 0.50% to 0% once their card scrolls into view.
 * The page ships with "0%" in the markup (and a hidden "0%" for screen readers), so without JS,
 * with reduced motion, or before the card is seen, nobody reads a fee SEAL doesn't charge.
 */
export const START = 0.5;
export const DURATION = 1300;
export const STAGGER = 140;

/** The figure shown `elapsed` ms into a row's countdown: fast at first, settling on zero. */
export function feeAt(elapsed: number, duration = DURATION, start = START) {
  if (elapsed <= 0) return start;
  if (elapsed >= duration) return 0;
  const remaining = (1 - elapsed / duration) ** 3;
  return Math.round(start * remaining * 100) / 100;
}

export function formatFee(value: number) {
  return value <= 0 ? "0%" : `${value.toFixed(2)}%`;
}

export function mountFeeTicker(root: HTMLElement | null) {
  if (!root || !("IntersectionObserver" in window)) return () => {};
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const values = [...root.querySelectorAll<HTMLElement>("[data-fee-value]")];
  if (motion.matches || values.length === 0) return () => {};

  let frame = 0;
  const settle = () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    root.classList.remove("is-ticking");
    for (const value of values) value.textContent = formatFee(0);
  };
  const run = () => {
    const started = performance.now();
    const step = (now: number) => {
      let done = true;
      values.forEach((value, index) => {
        const fee = feeAt(now - started - index * STAGGER);
        const text = formatFee(fee);
        if (value.textContent !== text) value.textContent = text;
        if (fee > 0) done = false;
        else value.classList.add("is-zero");
      });
      if (done) root.classList.remove("is-ticking");
      else frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      run();
    },
    { threshold: 0.5 },
  );

  root.classList.add("is-ticking");
  for (const value of values) value.textContent = formatFee(START);
  observer.observe(root);
  const onPreference = () => motion.matches && settle();
  motion.addEventListener("change", onPreference);
  return () => {
    settle();
    motion.removeEventListener("change", onPreference);
    for (const value of values) value.classList.remove("is-zero");
  };
}
