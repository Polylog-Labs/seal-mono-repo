import { EXTRA_DIGITS, balanceDigits } from "./balance-display";

/**
 * The balance figure as a mechanical counter, like an old fuel pump's: each digit sits on a wheel
 * that turns over as the figure moves. Display only.
 *
 * A frame's wheels come from the figure and its speed alone, so any frame paints on its own:
 * - the last wheel turns with the figure itself;
 * - every wheel above it turns over to its next digit just before that digit is due, taking
 *   `CARRY_SECONDS` at the figure's current speed (at least one step of the last digit, as a
 *   real counter's carry; continuously once that is its whole digit);
 * - every digit rolls whenever it changes, however briefly it shows: a wheel whose digit changes
 *   more often than `CARRY_SECONDS` rolls all the time;
 * - a wheel turning faster than `SPIN_ABOVE` digits a second (each digit on screen under 27 ms)
 *   spins as a blurred drum: its digits can't be read, so it shows motion, not numbers.
 *
 * `OdometerText` keeps the text exactly `balanceDigits`' (copying, tests and screen readers read
 * it); the wheels are drawn by `.odometer-wheel` in styles.css.
 */

/** One character of the figure; a digit carries how its wheel moves. At rest it has neither. */
export interface OdometerGlyph {
  /** The character, as `balanceDigits` writes it. */
  char: string;
  /** A turning wheel's position, from 0 up to 10 (0 again): 3.5 is halfway from 3 to 4. */
  roll?: number;
  /** A wheel too fast to read spins as a blurred drum, up or down with the figure. */
  spin?: "up" | "down";
}

/** Wheels turning faster than this many digits a second spin: each digit would show under 27 ms. */
export const SPIN_ABOVE = 37;
/**
 * How long a wheel takes to turn over to its next digit, at the figure's current speed: long
 * enough to see it roll. A wheel whose digit changes more often than this rolls all the time.
 */
export const CARRY_SECONDS = 0.4;
/** A wheel this close past a digit rests on it. */
const REST = 0.01;
const STEPS_PER_DOLLAR = 10 ** (2 + EXTRA_DIGITS);
const isDigit = (char: string) => char >= "0" && char <= "9";

/** The figure's two groups ("$1,234.56" and its extra digits) for `value`, moving at `perSecond` USD a second. */
export function odometerGlyphs(value: number, perSecond: number) {
  const { main, extra } = balanceDigits(value);
  const glyphs: OdometerGlyph[] = [...(main + extra)].map((char) => ({
    char,
  }));
  const steps = Math.max(0, value) * STEPS_PER_DOLLAR;
  const speed = Math.abs(perSecond) * STEPS_PER_DOLLAR;
  if (speed > 0) {
    // Steps of the last digit per digit of this wheel: 1, 10, 100…
    let place = 1;
    for (let i = glyphs.length - 1; i >= 0; i--) {
      if (!isDigit(glyphs[i].char)) continue;
      if (speed / place > SPIN_ABOVE) {
        glyphs[i].spin = perSecond > 0 ? "up" : "down";
      } else {
        const carry = Math.min(place, Math.max(1, speed * CARRY_SECONDS));
        const turned = ((steps % place) - (place - carry)) / carry;
        const roll =
          (Math.floor(steps / place) % 10) + Math.min(1, Math.max(0, turned));
        if (roll % 1 > REST) glyphs[i].roll = roll;
      }
      place *= 10;
    }
  }
  return {
    amount: main,
    main: glyphs.slice(0, main.length),
    extra: glyphs.slice(main.length),
  };
}

/**
 * Keeps one group of the figure in `root` as text and wheels, writing only what changed. It
 * rebuilds when the group's shape changes (another digit, a comma) or React has replaced the
 * group's text.
 */
export class OdometerText {
  private root: HTMLElement | null = null;
  private nodes: (Text | HTMLSpanElement)[] = [];
  private rolls: string[] = [];
  private shape = "";

  paint(root: HTMLElement | null, glyphs: readonly OdometerGlyph[]) {
    if (!root) return;
    const shape = glyphs
      .map(({ char }) => (isDigit(char) ? "0" : char))
      .join("");
    if (
      root !== this.root ||
      shape !== this.shape ||
      this.nodes[0]?.parentNode !== root ||
      root.childNodes.length !== this.nodes.length
    )
      this.build(root, glyphs, shape);
    glyphs.forEach(({ char, roll, spin }, i) => {
      const wheel = this.nodes[i];
      if (!(wheel instanceof HTMLSpanElement)) return;
      const face = wheel.firstChild as Text;
      if (face.data !== char) face.data = char;
      const motion = spin
        ? `spin-${spin}`
        : roll === undefined
          ? "rest"
          : "roll";
      if (wheel.dataset.wheel !== motion) wheel.dataset.wheel = motion;
      const position = roll?.toFixed(3);
      if (position && this.rolls[i] !== position) {
        wheel.style.setProperty("--odometer-roll", position);
        this.rolls[i] = position;
      }
    });
  }

  private build(
    root: HTMLElement,
    glyphs: readonly OdometerGlyph[],
    shape: string,
  ) {
    this.nodes = glyphs.map(({ char }) => {
      if (!isDigit(char)) return document.createTextNode(char);
      const wheel = document.createElement("span");
      wheel.className = "odometer-wheel";
      wheel.dataset.wheel = "rest";
      wheel.append(char);
      return wheel;
    });
    this.rolls = [];
    root.replaceChildren(...this.nodes);
    this.root = root;
    this.shape = shape;
  }
}
