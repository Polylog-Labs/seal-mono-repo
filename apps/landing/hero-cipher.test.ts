import { describe, expect, it } from "vitest";
import {
  CURSOR_STEP,
  DECRYPT_STEP,
  HOLD,
  MAIN_HOLD,
  holdFor,
  PHRASES,
  TICK,
  decodedView,
  parse,
  plainText,
  plan,
  sweptView,
  typed,
} from "./hero-cipher";

const noise = () => "#";
const steady = () => 0.5;

describe("hero cipher", () => {
  it("has the nine phrases, each in three lines, the last line accented", () => {
    expect(PHRASES.map(plainText)).toEqual([
      "Keep your onchain financial life private.",
      "Your privacy. No permission required.",
      "Your capital. No entry fees. No exit fees.",
      "Swap your assets. Keep your strategy private.",
      "Move your money. Keep your business private.",
      "Put your money to work. In private.",
      "Your money. Your keys. Your privacy.",
      "Make a market. Run your own private market.",
      "Privacy. Without compromise.",
    ]);
    for (const phrase of PHRASES) {
      const lines = parse(phrase);
      expect(lines).toHaveLength(3);
      expect(lines[2].every((word) => word.accent)).toBe(true);
      expect(lines[0].some((word) => word.accent)).toBe(false);
    }
  });

  it("sweeps the cursor letter by letter from the start, scrambling what it passes", () => {
    for (const phrase of PHRASES) {
      const timing = plan(parse(phrase));
      const letters = timing.chars.flat();
      expect(timing.passed).toEqual(
        letters.map((_, i) => (i + 1) * CURSOR_STEP),
      );
      // Every letter, in order, none skipped.
      const visited: number[] = [];
      for (let t = 0; t <= timing.sweepTime; t += 16) {
        const now = typed(timing.passed, t);
        if (visited.at(-1) !== now) visited.push(now);
      }
      expect(visited).toEqual([...visited.keys()]);
      expect(visited.at(-1)).toBe(letters.length);
      for (const char of letters) {
        // Readable ahead of the cursor, scrambled behind it.
        expect(sweptView(char, char.passed - 1, noise)).toEqual({
          text: char.final,
          cipher: false,
        });
        expect(sweptView(char, char.passed, noise).cipher).toBe(true);
        expect(sweptView(char, timing.sweepTime, noise)).toEqual({
          text: "#",
          cipher: true,
        });
      }
    }
  });

  it("decrypts the next phrase from its first letter on", () => {
    for (const phrase of PHRASES) {
      const timing = plan(parse(phrase));
      const letters = timing.chars.flat();
      letters.forEach((char, i) => {
        // Scrambled when it appears; the wave reaches each letter in reading order.
        expect(decodedView(char, 0, noise)).toEqual({
          text: "#",
          cipher: true,
        });
        expect(char.decoded).toBeGreaterThanOrEqual(
          i * DECRYPT_STEP + 2 * TICK,
        );
        expect(char.decoded).toBeLessThanOrEqual(i * DECRYPT_STEP + 4 * TICK);
        expect(decodedView(char, timing.decodeTime, noise)).toEqual({
          text: char.final,
          cipher: false,
        });
      });
      expect(timing.decodeTime).toBeLessThan(1600);
    }
    // "e" passes through "3"; "K" has no look-alike.
    const [keep] = plan(parse(["Keep", "your", "*it.*"]), steady).chars;
    expect(decodedView(keep[1], keep[1].decoded, noise)).toEqual({
      text: "3",
      cipher: true,
    });
    expect(keep[0].looked).toBe(keep[0].decoded);
  });

  it("steps glyphs slowly enough to see and holds each phrase two seconds, the last three", () => {
    expect(TICK).toBeGreaterThanOrEqual(55);
    expect(TICK).toBeLessThanOrEqual(80);
    expect(HOLD).toBe(2000);
    expect(MAIN_HOLD).toBe(3000);
    expect(PHRASES.map((_, i) => holdFor(i))).toEqual([
      2000, 2000, 2000, 2000, 2000, 2000, 2000, 2000, 3000,
    ]);
  });
});
