import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { IntentTimeoutSetting, parseIntentTimeout } from "./IntentTimeoutSetting";

function storage(saved?: string) {
  const values = new Map<string, string>();
  if (saved !== undefined) values.set("seal.intent-timeout-minutes", saved);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
}
afterEach(() => vi.unstubAllGlobals());
const checked = (html: string) =>
  [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)]
    .filter(([tag]) => /checked=""/.test(tag))
    .map(([tag]) => /aria-label="([^"]+)"/.exec(tag)?.[1]);

it("accepts only whole minutes from 0 to one year", () => {
  expect(parseIntentTimeout("75")).toBe(75);
  expect(parseIntentTimeout("0")).toBe(0);
  expect(parseIntentTimeout("525600")).toBe(525600);
  expect(parseIntentTimeout("525601")).toBeUndefined();
  expect(parseIntentTimeout("-1")).toBeUndefined();
  expect(parseIntentTimeout("0.5")).toBeUndefined();
  expect(parseIntentTimeout("")).toBeUndefined();
});

it("selects the default preset and leaves the custom field empty", () => {
  storage();
  const html = renderToStaticMarkup(<IntentTimeoutSetting />);
  expect(html).toContain('role="radiogroup"');
  expect(checked(html)).toEqual(["30 minutes"]);
  expect(html).toMatch(/placeholder="Custom"[^>]*value=""/);
});

it("shows a saved zero as No timeout and other values as custom minutes", () => {
  storage("0");
  expect(checked(renderToStaticMarkup(<IntentTimeoutSetting />))).toEqual([
    "No timeout",
  ]);
  storage("75");
  const html = renderToStaticMarkup(<IntentTimeoutSetting />);
  expect(checked(html)).toEqual([]);
  expect(html).toMatch(/placeholder="Custom"[^>]*value="75"/);
  expect(html).toContain("intent-timeout-custom is-active");
});
