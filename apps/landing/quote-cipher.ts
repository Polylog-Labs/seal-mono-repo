/**
 * The quotes decrypt once, as the hero heading's phrases do (hero-cipher.ts). Until a quote is
 * seen its letters stand scrambled; when it scrolls into view they turn, from the first on,
 * through look-alike characters into its text, and the quote's own HTML comes back. Quotes that
 * come into view together start a little apart. Scrolling back never scrambles a quote again, but
 * a mouse or pen moving onto its card does, and the same wave decrypts it. The page's HTML holds
 * every quote, so it reads without JavaScript and to search engines; screen readers hear the
 * text, never the noise, and with reduced motion nothing moves. Each visit shows the quotes in a
 * new random order, so none always leads. Legal excerpts stay in order and are plain until hover.
 */
import {
  DECRYPT_STEP,
  cipherStage,
  decodedView,
  live,
  parse,
  plan,
  scrambler,
} from "./hero-cipher";

/** However long a quote, its decrypting wave crosses it in about this long. */
export const QUOTE_SPAN = 1100;
/** Quotes that scroll into view together start decrypting this far apart. */
export const QUOTE_STAGGER = 140;

/** A quote's text as the page reads it, without the HTML's line breaks and indentation. */
export const quoteText = (raw: string) => raw.replace(/\s+/g, " ").trim();

/** How far apart a quote's letters start to decrypt: the hero's pace, quicker for a long quote. */
export const quoteStep = (letters: number) =>
  Math.min(DECRYPT_STEP, QUOTE_SPAN / Math.max(1, letters));

/** A quote as a single line of the cipher, so it wraps where its plain text does, and its times. */
export function quotePlan(raw: string, random: () => number = Math.random) {
  const lines = parse([quoteText(raw)]);
  const letters = lines
    .flat()
    .reduce((count, word) => count + [...word.text].length, 0);
  return { lines, timing: plan(lines, random, quoteStep(letters)) };
}

/**
 * Where a quote stands: scrambled until first seen, decrypting (or waiting its turn to), or
 * plain, its own HTML back.
 */
export type QuoteState = "sealed" | "decrypting" | "plain";

/**
 * Whether a pointer entering a quote's card decrypts it again: a mouse or a pen, never a touch,
 * and only once the quote reads plainly. A quote not yet seen is left to its first decrypt, and
 * one decrypting finishes its wave.
 */
export const hoverReplays = (state: QuoteState, pointerType: string) =>
  state === "plain" && (pointerType === "mouse" || pointerType === "pen");

/**
 * Scrambles a quote until `play`, which decrypts it and then restores its HTML. `replay`
 * scrambles a plain quote again and decrypts it at once, with fresh noise.
 */
function arm(text: HTMLElement, onEntry: boolean) {
  const original = text.innerHTML;
  const raw = text.textContent ?? "";
  let state: QuoteState = onEntry ? "sealed" : "plain";
  let frame: number | undefined;
  /** Puts the scrambled quote in place of its text, ready to decrypt. */
  const seal = () => {
    const { lines, timing } = quotePlan(raw);
    const stage = cipherStage(text, onEntry ? quoteText(raw) : undefined);
    const phrase = live(lines);
    stage.append(phrase.phrase);
    const show = scrambler(phrase, timing);
    show(decodedView, 0);
    return { show, timing };
  };
  let sealed = onEntry ? seal() : undefined;
  const restore = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (state !== "plain") text.innerHTML = original;
    state = "plain";
  };
  const play = (delay: number) => {
    if (!sealed || state !== "sealed") return;
    state = "decrypting";
    const { show, timing } = sealed;
    sealed = undefined;
    let elapsed = -delay;
    let last: number | undefined;
    const loop = (now: number) => {
      // A long gap (a background tab) counts as one frame, so nothing is skipped.
      elapsed += Math.min(now - (last ?? now), 100);
      last = now;
      if (elapsed >= timing.decodeTime) return restore();
      if (elapsed >= 0) show(decodedView, elapsed);
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
  };
  const replay = (pointerType: string) => {
    if (!hoverReplays(state, pointerType)) return;
    sealed = seal();
    state = "sealed";
    play(0);
  };
  return { play, replay, restore };
}

/** A uniformly random order of `items` (Fisher–Yates); `below(n)` picks an index under `n`. */
export function shuffled<T>(
  items: readonly T[],
  below: (n: number) => number = (n) => Math.floor(Math.random() * n),
): T[] {
  const order = [...items];
  for (let i = order.length - 1; i > 0; i--) {
    const j = below(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/** Moves the quote cards into a random order, before they are first seen. */
export function shuffleQuotes(root: ParentNode | null) {
  if (!root) return;
  root.append(...shuffled([...root.querySelectorAll(":scope > .quote")]));
}

export function mountQuoteCipher(root: ParentNode | null) {
  if (!root || !("IntersectionObserver" in window)) return () => {};
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  if (reduce.matches) return () => {};
  const quotes = new Map<Element, ReturnType<typeof arm>>();
  const seen = new IntersectionObserver(
    (entries) => {
      let order = 0;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        seen.unobserve(entry.target);
        quotes.get(entry.target)?.play(order++ * QUOTE_STAGGER);
      }
    },
    { threshold: 0.6 },
  );
  // The entire card or row is the hover target.
  const hover = new AbortController();
  for (const text of root.querySelectorAll<HTMLElement>(
    ".quote-text, .law-table td",
  )) {
    const onEntry = text.matches(".quote-text");
    const quote = arm(text, onEntry);
    quotes.set(text, quote);
    if (onEntry) seen.observe(text);
    text
      .closest<HTMLElement>(".quote, tr")
      ?.addEventListener(
        "pointerenter",
        (event) => quote.replay(event.pointerType),
        { signal: hover.signal },
      );
  }
  const stop = () => {
    seen.disconnect();
    hover.abort();
    for (const quote of quotes.values()) quote.restore();
    reduce.removeEventListener("change", follow);
  };
  // Reduced motion, chosen while the page is open: every quote reads plainly, at once.
  const follow = () => {
    if (reduce.matches) stop();
  };
  reduce.addEventListener("change", follow);
  return stop;
}
