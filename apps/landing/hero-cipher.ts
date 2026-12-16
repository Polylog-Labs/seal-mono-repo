/**
 * The hero heading as a cipher. A phrase holds with a blinking cursor at its end. Then the cursor
 * jumps to its start and sweeps it letter by letter, scrambling every letter it passes. At the end
 * the next phrase stands there scrambled, and decrypts from its first letter on, through
 * look-alike characters (DEC0D£R), into plain text; then it holds. The page's HTML holds the
 * first phrase, so it reads without JavaScript, and with reduced motion nothing moves. Screen
 * readers hear the first phrase only, never the noise.
 */

import { currentLocale, en, say } from "../shared/i18n/core.ts";

/** A line per entry; a line wrapped in `*` is accented in the brand gradient. */
export const PHRASES: readonly (readonly string[])[] = [
  en("Keep your onchain\nfinancial life\n*private.*").split("\n"),
  en("Your privacy.\nNo permission\n*required.*").split("\n"),
  en("Your capital.\nNo entry fees.\n*No exit fees.*").split("\n"),
  en("Swap your assets.\nKeep your strategy\n*private.*").split("\n"),
  en("Move your money.\nKeep your business\n*private.*").split("\n"),
  en("Put your money\nto work.\n*In private.*").split("\n"),
  en("Your money.\nYour keys.\n*Your privacy.*").split("\n"),
  en("Make a market.\nRun your own\n*private market.*").split("\n"),
  en("Privacy.\n*Without*\n*compromise.*").split("\n"),
];

/** How often scrambled glyphs change: stepped, slow enough to see each symbol. */
export const TICK = 65;
/** The cursor scrambles one letter this often as it sweeps the phrase. */
export const CURSOR_STEP = 26;
/** The next phrase's letters start to decrypt this far apart, from its first letter on. */
export const DECRYPT_STEP = 22;
/** A readable phrase stays this long before the cursor sweeps it. */
export const HOLD = 2000;
/** SEAL's own line, the last phrase, stays longer. */
export const MAIN_HOLD = 3000;
/** How long the phrase at `index` stays readable. */
export const holdFor = (index: number) =>
  index === PHRASES.length - 1 ? MAIN_HOLD : HOLD;

// About as wide as lowercase letters, so a scrambled word fills its own space; the occasional
// block reads as redacted text.
const NOISE = "▒#%&*$£€¥§<>/\\[]{}=+?!0123456789abcdefghknpqrstuvxz";
const LOOKALIKE: Record<string, string> = {
  a: "4",
  A: "4",
  b: "8",
  B: "8",
  c: "¢",
  e: "3",
  E: "€",
  g: "9",
  i: "1",
  I: "1",
  l: "1",
  L: "£",
  o: "0",
  O: "0",
  s: "5",
  S: "$",
  t: "7",
  T: "7",
  y: "¥",
  Y: "¥",
};

export interface Word {
  text: string;
  accent: boolean;
  /** Follows the word before it without a space, as in Chinese and Japanese. */
  joined?: boolean;
}
export type Line = Word[];

export function parse(phrase: readonly string[]): Line[] {
  return phrase.map((line) => {
    const accent = line.startsWith("*") && line.endsWith("*");
    const text = accent ? line.slice(1, -1) : line;
    return words(text).map((word) => ({ ...word, accent }));
  });
}

/** Chinese and Japanese have no spaces: a line breaks, and scrambles, between their words. */
function words(text: string): { text: string; joined?: boolean }[] {
  const locale = currentLocale();
  if (locale !== "zh-CN" && locale !== "ja")
    return text.split(" ").map((word) => ({ text: word }));
  const found: { text: string; joined?: boolean }[] = [];
  for (const { segment, isWordLike } of new Intl.Segmenter(locale, {
    granularity: "word",
  }).segment(text)) {
    const last = found.at(-1);
    // Punctuation stays with the word before it.
    if (last && !isWordLike) last.text += segment;
    else found.push({ text: segment, joined: found.length > 0 });
  }
  return found;
}

const joinWords = (line: Line) =>
  line.map((word, i) => (i && !word.joined ? " " : "") + word.text).join("");

/** The phrases in the page's language. A translation keeps three lines, the last one accented. */
export const phrases = () =>
  PHRASES.map((phrase) => {
    const lines = say(phrase.join("\n")).split("\n");
    return lines.length === phrase.length ? lines : [...phrase];
  });

/** Plain text, for the accessible name. */
export const plainText = (phrase: readonly string[]) =>
  parse(phrase)
    .map(joinWords)
    .join(currentLocale() === "ja" || currentLocale() === "zh-CN" ? "" : " ");

/** When one letter changes. Times in ms from the start of its phase. */
export interface CharPlan {
  final: string;
  look?: string;
  /** Sweeping: the cursor passes the letter, which shows its look-alike, then noise. */
  passed: number;
  encrypted: number;
  /** Decrypting: noise before this, then the look-alike, then the letter. */
  decoded: number;
  looked: number;
}

/**
 * Times for every letter of a phrase, in reading order. `random` returns [0, 1); `step` is how
 * far apart its letters start to decrypt.
 */
export function plan(
  lines: Line[],
  random: () => number = Math.random,
  step = DECRYPT_STEP,
) {
  let letter = 0;
  const chars: CharPlan[][] = lines.flat().map((word) =>
    [...word.text].map((final) => {
      const look = LOOKALIKE[final];
      const i = letter++;
      const passed = (i + 1) * CURSOR_STEP;
      // Two to four glyphs after the wave reaches it, then the look-alike for one step.
      const decoded = i * step + (2 + Math.floor(random() * 3)) * TICK;
      return {
        final,
        look,
        passed,
        encrypted: passed + (look ? TICK : 0),
        decoded,
        looked: decoded + (look ? TICK : 0),
      };
    }),
  );
  const all = chars.flat();
  return {
    chars,
    /** When the sweeping cursor moves past each letter, in reading order. */
    passed: all.map((char) => char.passed),
    /** The cursor reaches the end and every letter is scrambled. */
    sweepTime: Math.max(...all.map((char) => char.encrypted)),
    decodeTime: Math.max(...all.map((char) => char.looked)),
  };
}

export type CharView = { text: string; cipher: boolean };

/** What a letter shows `t` ms into the sweep. `noise` gives its scrambled glyph. */
export function sweptView(
  char: CharPlan,
  t: number,
  noise: () => string,
): CharView {
  if (t < char.passed) return { text: char.final, cipher: false };
  if (t < char.encrypted) return { text: char.look!, cipher: true };
  return { text: noise(), cipher: true };
}

/** What a letter of the next phrase shows `t` ms into decrypting. */
export function decodedView(
  char: CharPlan,
  t: number,
  noise: () => string,
): CharView {
  if (t < char.decoded) return { text: noise(), cipher: true };
  if (t < char.looked) return { text: char.look!, cipher: true };
  return { text: char.final, cipher: false };
}

/** How many letters, from the start, the cursor has passed at `t`: it sits after that many. */
export function typed(passed: number[], t: number) {
  const next = passed.findIndex((time) => time > t);
  return next < 0 ? passed.length : next;
}

const glyph = () => NOISE[Math.floor(Math.random() * NOISE.length)];

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
) {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

/** A phrase laid out as its plain text: the stack of these sizes the heading for every phrase. */
function sizer(lines: Line[]) {
  const phrase = element("span", "cipher-phrase cipher-sizer");
  for (const line of lines) {
    const row = element("span", "cipher-line");
    line.forEach((word, i) => {
      if (i && !word.joined) row.append(" ");
      const text = element("span", word.accent ? "accent" : "");
      text.textContent = word.text;
      row.append(text);
    });
    phrase.append(row);
  }
  return phrase;
}

/**
 * The live phrase. Each letter has a slot as wide as the letter itself, and scrambled glyphs draw
 * centred in it, so nothing beside them moves and the cursor lines up with the letters. A word
 * whose letters all read plainly shows its plain text instead, with its kerning and gradient.
 */
export function live(lines: Line[]) {
  const phrase = element("span", "cipher-phrase cipher-live");
  /** The glyph of every letter, by word. */
  const cells: HTMLSpanElement[][] = [];
  /** Every letter's slot, in reading order, where the cursor is measured. */
  const slots: HTMLSpanElement[] = [];
  const words: HTMLSpanElement[] = [];
  for (const line of lines) {
    const row = element("span", "cipher-line");
    // An accented line's letters step through its gradient's colours, as the plain text does.
    const accented = joinWords(line.filter((word) => word.accent));
    let position = 0;
    line.forEach((word, i) => {
      if (i && !word.joined) {
        row.append(" ");
        position++;
      }
      const box = element(
        "span",
        `cipher-word is-plain${word.accent ? " is-accent" : ""}`,
      );
      const size = element("span", "cipher-size");
      size.textContent = word.text;
      const clip = element("span", "cipher-clip");
      const text = element("span", "cipher-text");
      const glyphs = [...word.text].map((letter) => {
        const slot = element("span", "cipher-slot");
        const ghost = element("span", "cipher-ghost");
        ghost.textContent = letter;
        const cell = element("span", "cipher-cell");
        const glyph = element("span", "cipher-glyph");
        glyph.textContent = letter;
        cell.append(glyph);
        if (word.accent) {
          const along = position / Math.max(1, accented.length - 1);
          slot.style.setProperty(
            "--mix",
            `${Math.round(Math.min(1, along / 0.8) * 100)}%`,
          );
        }
        position += letter.length;
        slot.append(ghost, cell);
        text.append(slot);
        slots.push(slot);
        return glyph;
      });
      clip.append(text);
      box.append(size, clip);
      row.append(box);
      words.push(box);
      cells.push(glyphs);
    });
    phrase.append(row);
  }
  return { phrase, cells, slots, words };
}

function paint(phrase: ReturnType<typeof live>, views: CharView[][]) {
  views.forEach((word, w) => {
    let plain = true;
    word.forEach((view, c) => {
      const cell = phrase.cells[w][c];
      if (cell.textContent !== view.text) cell.textContent = view.text;
      cell.classList.toggle("is-cipher", view.cipher);
      plain &&= !view.cipher;
    });
    phrase.words[w].classList.toggle("is-plain", plain);
  });
}

/** What a letter shows `t` ms into a phase: `sweptView` or `decodedView`. */
export type View = (char: CharPlan, t: number, noise: () => string) => CharView;

/**
 * Paints a live phrase `t` ms into one phase. Glyphs change once a tick, so a cipher steps rather
 * than blurs; letters switch between plain and scrambled on the exact frame the cursor or the
 * decrypting wave reaches them. Each phase takes a painter of its own, with fresh glyphs.
 */
export function scrambler(
  phrase: ReturnType<typeof live>,
  timing: ReturnType<typeof plan>,
) {
  let glyphs: string[][] = [];
  let tick = -1;
  return (view: View, t: number) => {
    const now = Math.floor(t / TICK);
    if (now !== tick) {
      tick = now;
      glyphs = phrase.cells.map((word) => word.map(glyph));
    }
    paint(
      phrase,
      timing.chars.map((word, w) =>
        word.map((char, c) => view(char, t, () => glyphs[w][c])),
      ),
    );
  };
}

/**
 * Screen readers keep the original content or the supplied plain text, never the cipher.
 * A table cell's original contents also keep its columns and line breaks in place.
 */
export function cipherStage(target: HTMLElement, text?: string) {
  const label = element(
    "span",
    text === undefined ? "cipher-source" : "visually-hidden",
  );
  if (text === undefined) label.append(...target.childNodes);
  else label.textContent = text;
  const stage = element("span", "cipher");
  stage.setAttribute("aria-hidden", "true");
  target.replaceChildren(label, stage);
  return stage;
}

export function mountHeroCipher(heading: HTMLElement | null) {
  if (!heading) return () => {};
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const original = heading.innerHTML;
  const texts = phrases();
  const lines = texts.map((phrase) => parse(phrase));
  let running: (() => void) | undefined;

  const start = () => {
    const stage = cipherStage(heading, plainText(texts[0]));
    stage.append(...lines.map(sizer));

    let index = 0;
    let current = live(lines[index]);
    let timing = plan(lines[index]);
    stage.append(current.phrase);
    // The first phrase is already readable in the HTML.
    paint(
      current,
      timing.chars.map((word) =>
        word.map((char) => ({ text: char.final, cipher: false })),
      ),
    );

    const cursor = element("span", "cipher-cursor");
    stage.append(cursor);
    let at = -1;
    /** Puts the cursor after `letters` letters, measured on the letters' slots. */
    const place = (letters: number, force = false) => {
      if (letters === at && !force) return;
      at = letters;
      const box =
        current.slots[Math.max(0, letters - 1)].getBoundingClientRect();
      const origin = stage.getBoundingClientRect();
      const x = (letters ? box.right : box.left) - origin.left;
      const y = box.top + box.height / 2 - origin.top;
      cursor.style.transform = `translate(${x}px, ${y}px)`;
      cursor.classList.toggle("is-before", letters === 0);
    };
    const end = () => current.slots.length;
    place(end());
    const replace = () => place(at, true);
    addEventListener("resize", replace);
    void document.fonts?.ready.then(replace);

    let phase: "hold" | "sweep" | "decrypt" = "hold";
    let elapsed = 0;
    let show = scrambler(current, timing);

    stage.classList.add("is-idle");
    const step = () => {
      if (phase === "hold") {
        if (elapsed < holdFor(index)) return;
        // The cursor jumps to the start and sweeps the phrase.
        phase = "sweep";
        elapsed = 0;
        show = scrambler(current, timing);
        stage.classList.remove("is-idle");
        place(0);
      }
      if (phase === "sweep") {
        show(sweptView, elapsed);
        place(typed(timing.passed, elapsed));
        if (elapsed < timing.sweepTime) return;
        // At the end: the next phrase, scrambled, with the cursor at its end.
        index = (index + 1) % lines.length;
        current.phrase.remove();
        current = live(lines[index]);
        timing = plan(lines[index]);
        stage.insertBefore(current.phrase, cursor);
        phase = "decrypt";
        elapsed = 0;
        show = scrambler(current, timing);
        show(decodedView, elapsed);
        place(end(), true);
        return;
      }
      show(decodedView, elapsed);
      if (elapsed >= timing.decodeTime) {
        stage.classList.add("is-idle");
        phase = "hold";
        elapsed = 0;
      }
    };

    let visible = true;
    let frame: number | undefined;
    let last: number | undefined;
    const loop = (now: number) => {
      // A long gap (a paused tab) counts as one frame, so nothing is skipped.
      elapsed += Math.min(now - (last ?? now), 100);
      last = now;
      step();
      frame = requestAnimationFrame(loop);
    };
    const resume = () => {
      const go = visible && document.visibilityState === "visible";
      if (go && frame === undefined) {
        last = undefined;
        frame = requestAnimationFrame(loop);
      }
      if (!go && frame !== undefined) {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
    };
    // Off screen or in a background tab, nothing runs.
    const seen = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      resume();
    });
    seen.observe(heading);
    document.addEventListener("visibilitychange", resume);
    resume();
    running = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      removeEventListener("resize", replace);
      seen.disconnect();
      document.removeEventListener("visibilitychange", resume);
      heading.innerHTML = original;
      running = undefined;
    };
  };

  const follow = () => {
    if (reduce.matches) running?.();
    else if (!running) start();
  };
  follow();
  reduce.addEventListener("change", follow);
  return () => {
    reduce.removeEventListener("change", follow);
    running?.();
  };
}
