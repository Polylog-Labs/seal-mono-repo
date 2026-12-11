import { describe, expect, it } from "vitest";
import { keyboardInset } from "./keyboard-inset";

const visual = (height: number, offsetTop = 0, scale = 1) => ({
  height,
  offsetTop,
  scale,
});

describe("keyboardInset", () => {
  it("is what an open keyboard covers at the bottom of the layout viewport", () => {
    // iPhone 13: 844 px tall, a 336 px keyboard.
    expect(keyboardInset(844, visual(508), true)).toBe(336);
    // Safari scrolled the focused field up: the visual viewport starts lower down.
    expect(keyboardInset(844, visual(508, 40), true)).toBe(296);
  });

  it("is nothing without a field in focus, or with no visual viewport", () => {
    expect(keyboardInset(844, visual(508), false)).toBe(0);
    expect(keyboardInset(844, undefined, true)).toBe(0);
    expect(keyboardInset(844, null, true)).toBe(0);
  });

  it("ignores toolbars that come and go", () => {
    expect(keyboardInset(844, visual(844 - 83), true)).toBe(0);
    expect(keyboardInset(667, visual(667), true)).toBe(0);
  });

  it("ignores a pinch-zoomed page", () => {
    expect(keyboardInset(844, visual(422, 0, 2), true)).toBe(0);
  });

  it("is nothing when the layout viewport itself shrank for the keyboard", () => {
    // Chrome with resizes-content: fixed and sticky elements already sit above it.
    expect(keyboardInset(508, visual(508), true)).toBe(0);
  });
});
