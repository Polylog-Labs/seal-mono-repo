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

  it("keeps the keyboard open as Safari pans to the bottom of the form", () => {
    expect(keyboardInset(488, visual(257, 194), true)).toBe(37);
    expect(keyboardInset(488, visual(257, 231), true)).toBe(0);
    expect(keyboardInset(488, visual(257, 232), true)).toBe(0);
  });

  it("is nothing without a field in focus, or with no visual viewport", () => {
    expect(keyboardInset(844, visual(508), false)).toBeNull();
    expect(keyboardInset(844, undefined, true)).toBeNull();
    expect(keyboardInset(844, null, true)).toBeNull();
  });

  it("ignores toolbars that come and go", () => {
    expect(keyboardInset(844, visual(844 - 83), true)).toBeNull();
    expect(keyboardInset(667, visual(667), true)).toBeNull();
  });

  it("ignores a pinch-zoomed page", () => {
    expect(keyboardInset(844, visual(422, 0, 2), true)).toBeNull();
  });

  it("is nothing when the layout viewport itself shrank for the keyboard", () => {
    // Chrome with resizes-content: fixed and sticky elements already sit above it.
    expect(keyboardInset(508, visual(508), true)).toBeNull();
  });
});
