import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PriceSettings } from "./PriceSettings";

it("offers the portfolio price source, on-chain by default", () => {
  const html = renderToStaticMarkup(<PriceSettings />);
  expect(html).toMatch(
    /role="group" aria-label="Portfolio values"[\s\S]*aria-pressed="true">On-chain only/,
  );
  expect(html).not.toMatch(/type="radio"/);
});
