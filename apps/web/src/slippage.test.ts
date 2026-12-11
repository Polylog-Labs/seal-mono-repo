import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_SLIPPAGE,
  defaultSlippage,
  parseSlippageBps,
  SLIPPAGE_PRESETS,
  STABLE_SLIPPAGE,
} from "./slippage";
import { SlippageSettings } from "./components/SwapSlippage";
import { initialAppPath } from "./network";

it.each([
  ["0", 0],
  ["0.1", 10],
  [".5", 50],
  ["0.29", 29],
  ["1.23", 123],
  ["99.99", 9999],
] as const)("parses %s percent exactly", (input, expected) => {
  expect(parseSlippageBps(input)).toBe(expected);
});
it.each(["", "-1", "100", "1e2", "0.001", "NaN", "Infinity", "1,2", " "])(
  "rejects invalid slippage %s",
  (input) => {
    expect(parseSlippageBps(input)).toBeUndefined();
  },
);
it("opens the account at the root while preserving explicit payment links", () => {
  expect(initialAppPath("/", "", "")).toBeUndefined();
  expect(initialAppPath("/", "?network=base", "#pool")).toBeUndefined();
  expect(initialAppPath("/", "", "#request=payment")).toBeUndefined();
  expect(initialAppPath("/app", "?network=base", "#pool")).toBe(
    "/?network=base#pool",
  );
  expect(initialAppPath("/app", "", "#request=payment")).toBe(
    "/#request=payment",
  );
});

it("offers 0.1%, 0.5% and 1%", () => {
  expect([...SLIPPAGE_PRESETS]).toEqual(["0.1", "0.5", "1"]);
  const html = renderToStaticMarkup(
    createElement(SlippageSettings, { value: "0.1", onChange: () => {} }),
  );
  expect(html).toContain('aria-pressed="true">0.1%</button>');
  expect(html).toContain(">0.5%</button>");
  expect(html).toContain(">1%</button>");
});

it("starts a swap between two dollar stablecoins at 0.1%, everything else at 0.5%", () => {
  expect(STABLE_SLIPPAGE).toBe("0.1");
  expect(DEFAULT_SLIPPAGE).toBe("0.5");
  expect(defaultSlippage("USDC", "USDT", "market")).toBe("0.1");
  expect(defaultSlippage("USDT", "DAI", "market")).toBe("0.1");
  expect(defaultSlippage("USDC", "WETH", "market")).toBe("0.5");
  expect(defaultSlippage("WETH", "USDC", "market")).toBe("0.5");
  // EURC isn't a dollar: the pair moves with the exchange rate.
  expect(defaultSlippage("USDC", "EURC", "market")).toBe("0.5");
  // A maker quotes under the reference by its spread, so private quotes keep 0.5%.
  expect(defaultSlippage("USDC", "USDT", "rfq")).toBe("0.5");
});
