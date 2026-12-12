import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OrdersPanel, type OrderRow } from "./OrdersPanel";

const row: OrderRow = {
  id: "0x1",
  time: Date.UTC(2026, 10, 27, 12),
  type: "Limit",
  sell: "10.00 USDC",
  receive: "9.98 USDT",
  status: "Open",
  tone: "open",
};

describe("the open orders panel", () => {
  it("while their state is read, says neither how many nor that there are none", () => {
    const html = renderToStaticMarkup(
      <OrdersPanel
        open={[row]}
        history={[]}
        slots={{ used: 1, total: 15 }}
        loading
      />,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Reading your orders");
    expect(html).not.toContain("No open orders");
    expect(html).not.toContain("Open orders (1)");
    expect(html).not.toContain("order slots used");
    expect(html).not.toContain("10.00 USDC");
  });

  it("once read, lists them with their count", () => {
    const html = renderToStaticMarkup(
      <OrdersPanel open={[row]} history={[]} slots={{ used: 1, total: 15 }} />,
    );
    expect(html).not.toContain("aria-busy");
    expect(html).toContain("Open orders (1)");
    expect(html).toContain("1 of 15 order slots used");
    expect(html).toContain("10.00 USDC");
    expect(
      renderToStaticMarkup(<OrdersPanel open={[]} history={[]} />),
    ).toContain("No open orders");
  });
});
