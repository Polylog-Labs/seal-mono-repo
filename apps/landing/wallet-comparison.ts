import { TICK } from "./hero-cipher";

const GLYPHS = "0123456789ABCDEF#%*=<>/[]";
const WAVE = 860;

/** Sweep through the numbers in reading order, keeping the dollar sign anchored. */
function scramble(from: string, to: string, progress: number) {
  // Masked figures omit grouping commas and transaction signs.
  const width = Math.max(from.length, to.length);
  const align = (text: string) =>
    text.startsWith("$") ? text.padEnd(width) : text.padStart(width);
  const initial = align(from);
  return [...align(to)]
    .map((char, column) => {
      const age = progress - column * 16;
      if (age < 0) return initial[column];
      if (age >= 3 * TICK || initial[column] === char) return char;
      return GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
    })
    .join("")
    .trim();
}

/** The HTML is the public view. Only the example figures marked as masked can change.
 * Margin execution stays visible in both views. */
export function mountWalletComparison(section: HTMLElement | null) {
  if (!section) return () => {};
  const control = section.querySelector<HTMLElement>(".account-view")!;
  const world = control.querySelector<HTMLInputElement>(
    'input[value="world"]',
  )!;
  const account = section.querySelector<HTMLElement>(".private-account")!;
  const examples = section.querySelectorAll(".public-account .account-amount");
  const fields = [
    ...account.querySelectorAll<HTMLElement>(".account-amount[aria-hidden]"),
  ].map((amount, index) => {
    const label = amount.previousElementSibling!;
    return {
      amount,
      label,
      privateLabel: label.textContent!,
      mask: amount.textContent!,
      value: examples[index].textContent!,
    };
  });
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;
  let observer: IntersectionObserver | undefined;
  const show = (locked: boolean) => {
    cancelAnimationFrame(frame);
    account.toggleAttribute("data-locked", locked);
    account.style.removeProperty("--wave");
    for (const { amount, mask, value } of fields) {
      amount.textContent = locked ? mask : value;
      amount.removeAttribute("data-scrambling");
    }
  };
  const change = (hold = 0) => {
    observer?.disconnect();
    cancelAnimationFrame(frame);
    const locked = world.checked;
    for (const { label, privateLabel, value } of fields) {
      label.textContent = locked ? privateLabel : value;
    }
    if (motion.matches) return show(locked);

    const start = performance.now() + hold;
    const initial = fields.map(({ amount }) => amount.textContent!);
    if (!locked) {
      // Reveal each token icon only when its own figure has finished decoding.
      for (const { amount } of fields)
        amount.toggleAttribute("data-scrambling", true);
      account.removeAttribute("data-locked");
    }
    let tick = -1;
    const draw = (now: number) => {
      const elapsed = now - start;
      if (elapsed >= WAVE) return show(locked);
      if (elapsed >= 0) {
        account.style.setProperty("--wave", String(elapsed / WAVE));
        const next = Math.floor(elapsed / TICK);
        if (next !== tick) {
          tick = next;
          fields.forEach(({ amount, mask, value }, i) => {
            const age = elapsed - i * 125;
            if (age < 0) return;
            const target = locked ? mask : value;
            const text = scramble(initial[i], target, age);
            amount.textContent = text;
            amount.toggleAttribute(
              "data-scrambling",
              locked || text !== target,
            );
          });
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
  };
  const select = () => change();
  const reduce = () => {
    if (motion.matches) change();
  };
  world.checked = true;
  control.hidden = false;
  control.addEventListener("change", select);
  motion.addEventListener("change", reduce);
  if (!motion.matches && "IntersectionObserver" in window) {
    observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          show(false);
          change(530);
        }
      },
      { rootMargin: "0px 0px -85px" },
    );
    observer.observe(account);
  }
  return () => {
    observer?.disconnect();
    control.removeEventListener("change", select);
    motion.removeEventListener("change", reduce);
    control.hidden = true;
    for (const { label, privateLabel } of fields)
      label.textContent = privateLabel;
    show(true);
  };
}
