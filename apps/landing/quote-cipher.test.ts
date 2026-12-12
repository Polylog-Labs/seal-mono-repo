import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DECRYPT_STEP, TICK, decodedView } from "./hero-cipher";
import {
  QUOTE_SPAN,
  QUOTE_STAGGER,
  type QuoteState,
  hoverReplays,
  quotePlan,
  quoteStep,
  quoteText,
  shuffled,
} from "./quote-cipher";

const noise = () => "#";
const steady = () => 0.5;
const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const all = (pattern: RegExp) =>
  [...page.matchAll(pattern)].map((match) => quoteText(match[1]));
const quotes = all(/<p class="quote-text">([^<]*)<\/p>/g);
const names = all(/<figcaption>([^<]*)<\/figcaption>/g);

describe("quote cipher", () => {
  it("reads the page's nine quotes as written, each attributed by name only", () => {
    expect(quotes).toEqual([
      "“Your net worth should not be a public API.”",
      "“…what you do with the cash in your pocket and who you buy from or give money to is your business…”",
      "“It's about the ability to make a mistake without having it follow you for the rest of your life.”",
      "“Computerization is robbing individuals of the ability to monitor and control the ways information about them is used.”",
      "“…the right to maintain direct and exclusive control over our own assets is fundamental to the future of our liberty, privacy, and autonomy.”",
      "“Cryptography rearranges power: it configures who can do what, from what.”",
      "“Visibility is a trap.”",
      "“Over himself, over his own body and mind, the individual is sovereign.”",
      "“Those who would give up essential Liberty, to purchase a little temporary Safety, deserve neither Liberty nor Safety.”",
    ]);
    expect(names).toEqual([
      "Maxime Desalle",
      "Zooko Wilcox",
      "Edward Snowden",
      "David Chaum",
      "Peter Van Valkenburgh",
      "Phillip Rogaway",
      "Michel Foucault",
      "John Stuart Mill",
      "Benjamin Franklin",
    ]);
  });

  it("shuffles into a permutation, each order as likely as any other", () => {
    const items = [0, 1, 2, 3];
    // Fisher–Yates with these picks swaps 3↔0, then 2↔2, then 1↔0.
    const picks = [0, 2, 0];
    expect(shuffled(items, () => picks.shift()!)).toEqual([1, 3, 2, 0]);
    expect(items).toEqual([0, 1, 2, 3]);
    // Every pick sequence gives a different order: 4! of them, each once.
    const orders = new Set<string>();
    for (let a = 0; a < 4; a++)
      for (let b = 0; b < 3; b++)
        for (let c = 0; c < 2; c++) {
          const seq = [a, b, c];
          orders.add(shuffled(items, () => seq.shift()!).join());
        }
    expect(orders.size).toBe(24);
    for (const order of orders)
      expect(order.split(",").sort().join()).toBe("0,1,2,3");
  });

  it("drops the HTML's line breaks and indentation, keeping every character", () => {
    expect(quoteText("\n    “…what you do\n      with the cash…”\n  ")).toBe(
      "“…what you do with the cash…”",
    );
    const { lines } = quotePlan("\n  “Your net\n    worth.”  ");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual([
      { text: "“Your", accent: false },
      { text: "net", accent: false },
      { text: "worth.”", accent: false },
    ]);
  });

  it("decrypts again for a mouse or pen on a plain quote, never mid-wave, unseen or by touch", () => {
    const states: QuoteState[] = ["sealed", "decrypting", "plain"];
    const pointers = ["mouse", "pen", "touch", ""];
    const replays = states.flatMap((state) =>
      pointers
        .filter((pointer) => hoverReplays(state, pointer))
        .map((pointer) => `${state}:${pointer}`),
    );
    expect(replays).toEqual(["plain:mouse", "plain:pen"]);
  });

  it("keeps the hero's pace for a short quote and crosses a long one as quickly", () => {
    expect(quoteStep(10)).toBe(DECRYPT_STEP);
    expect(quoteStep(200)).toBe(QUOTE_SPAN / 200);
    expect(quoteStep(0)).toBe(DECRYPT_STEP);
    expect(QUOTE_STAGGER).toBeGreaterThanOrEqual(60);
    expect(QUOTE_STAGGER).toBeLessThanOrEqual(200);
  });

  it("decrypts every quote from its first letter into its exact text, in under two seconds", () => {
    for (const quote of quotes) {
      const { timing } = quotePlan(quote);
      const letters = timing.chars.flat();
      const step = quoteStep(letters.length);
      const read = (t: number) =>
        timing.chars
          .map((word) =>
            word.map((char) => decodedView(char, t, noise).text).join(""),
          )
          .join(" ");
      // Scrambled until the wave reaches each letter, in reading order.
      expect(letters.every((char) => decodedView(char, 0, noise).cipher)).toBe(
        true,
      );
      letters.forEach((char, i) => {
        expect(char.decoded).toBeGreaterThanOrEqual(i * step + 2 * TICK);
        expect(char.decoded).toBeLessThanOrEqual(i * step + 4 * TICK);
      });
      expect(read(timing.decodeTime)).toBe(quote);
      expect(timing.decodeTime).toBeLessThanOrEqual(QUOTE_SPAN + 5 * TICK);
      expect(timing.decodeTime).toBeLessThan(2000);
    }
    // The short quote decrypts at the hero's pace, and its "o" passes through "0".
    const [your] = quotePlan(quotes[0], steady).timing.chars;
    expect(your[2].decoded).toBe(2 * DECRYPT_STEP + 3 * TICK);
    expect(decodedView(your[2], your[2].decoded, noise)).toEqual({
      text: "0",
      cipher: true,
    });
  });
});
