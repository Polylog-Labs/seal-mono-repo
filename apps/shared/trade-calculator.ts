import { t } from "./i18n/core.ts";
import {
  LIQUIDATION_THRESHOLDS,
  outcomeAt,
  parsePositive,
  simulate,
  validInputs,
  type CalculatorInputs,
  type CalculatorResult,
  type Direction,
} from "./leverage-math.ts";

export interface TradeScenario {
  direction: Direction;
  marginValue: number;
  entryPrice: number;
  expectedPrice: number;
  leverage: number;
  liquidationThreshold?: number;
}

interface CalculatorMarket {
  base: string;
  quote: string;
  thresholds: Record<Direction, number>;
}

export interface TradeEstimate {
  inputs: CalculatorInputs;
  result: CalculatorResult;
  status: "ready" | "unhealthy-at-entry" | "liquidation-before-target";
}

// A short needs (1 + leverage) × 0.78 > leverage at entry. The last healthy 0.1× step is 3.5×.
const maxLeverage = { long: 5, short: 3.5 };

/** The margin value is entered in quote units. A long holds the base asset. */
export function estimateTrade(
  scenario: TradeScenario,
): TradeEstimate | undefined {
  const { direction, marginValue, entryPrice, expectedPrice, leverage } =
    scenario;
  if (
    !["long", "short"].includes(direction) ||
    !Number.isFinite(marginValue) ||
    marginValue <= 0 ||
    leverage > maxLeverage[direction]
  )
    return;
  const inputs: CalculatorInputs = {
    direction,
    margin: direction === "long" ? marginValue / entryPrice : marginValue,
    currentPrice: entryPrice,
    expectedPrice,
    leverage,
    liquidationThreshold:
      scenario.liquidationThreshold ??
      LIQUIDATION_THRESHOLDS[direction === "long" ? "volatile" : "stable"],
  };
  if (!validInputs(inputs)) return;
  const result = simulate(inputs);
  if (
    ![
      result.marginValue,
      result.notional,
      result.size,
      result.collateral,
      result.debt,
      result.expected.equity,
      result.expected.pnl,
      result.expected.returnOnMargin,
      result.expected.returnOnMargin * 100,
      result.liquidationPrice ?? 0,
    ].every(Number.isFinite)
  )
    return;
  return {
    inputs,
    result,
    status: result.now.liquidated
      ? "unhealthy-at-entry"
      : result.expected.liquidated
        ? "liquidation-before-target"
        : "ready",
  };
}

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const amount = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const small = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 5 });
const quantity = (n: number) => (Math.abs(n) < 1 ? small : amount).format(n);
function tick(n: number) {
  const label = (Math.abs(n) < 1 ? small : compact).format(n);
  return label.length > 10 ? n.toExponential(2) : label;
}
const input = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 12,
});
export function expectedPrice(entry: number, direction: Direction) {
  return input.format(entry * (direction === "long" ? 1.2 : 0.8));
}

/** Plot the pre-liquidation estimates; the shaded region does not forecast an exit. */
function drawChart(
  chart: SVGSVGElement,
  { inputs, result, status }: TradeEstimate,
  quote: string,
) {
  chart.querySelector("g")?.remove();
  if (status !== "ready") {
    chart.setAttribute("hidden", "");
    return;
  }
  const low = Math.min(inputs.currentPrice * 0.4, inputs.expectedPrice * 0.9);
  const high = Math.max(inputs.currentPrice * 1.6, inputs.expectedPrice * 1.1);
  const outcomes = Array.from({ length: 81 }, (_, index) =>
    outcomeAt(inputs, low + ((high - low) * index) / 80),
  ).filter((point) => !point.liquidated && Number.isFinite(point.pnl));
  if (!Number.isFinite(high - low) || !outcomes.length) {
    chart.setAttribute("hidden", "");
    return;
  }
  chart.removeAttribute("hidden");
  const minimum = Math.min(0, ...outcomes.map((point) => point.pnl));
  const maximum = Math.max(0, ...outcomes.map((point) => point.pnl));
  const spread = Math.max(maximum - minimum, result.marginValue * 0.2);
  const yLow = minimum - spread * 0.1;
  const yHigh = maximum + spread * 0.1;
  const levels = [...new Set([minimum, 0, maximum])].map((value) => ({
    value,
    label: `${value < 0 ? "−" : ""}${quote === "USDC" ? "$" : ""}${tick(Math.abs(value))}`,
  }));
  // Sub-unit quotes can need several leading zeroes on the P&L axis.
  const left = Math.max(52, ...levels.map(({ label }) => 8 + label.length * 8)),
    right = 326,
    top = 14,
    bottom = 154;
  const x = (price: number) =>
    left + ((price - low) / (high - low)) * (right - left);
  const y = (pnl: number) =>
    bottom - ((pnl - yLow) / (yHigh - yLow)) * (bottom - top);
  if (![spread, yLow, yHigh, yHigh - yLow].every(Number.isFinite)) {
    chart.setAttribute("hidden", "");
    return;
  }
  const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
  chart.append(group);
  const shape = (
    tag: string,
    attributes: Record<string, string | number>,
    text?: string,
  ) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes))
      node.setAttribute(name, String(value));
    if (text !== undefined) node.textContent = text;
    group.append(node);
    return node;
  };
  const liquidation = result.liquidationPrice;
  if (liquidation !== undefined && liquidation >= low && liquidation <= high) {
    const edge = x(liquidation);
    shape("rect", {
      x: inputs.direction === "long" ? left : edge,
      y: top,
      width: inputs.direction === "long" ? edge - left : right - edge,
      height: bottom - top,
      class: "trade-chart-risk-zone",
    });
    shape("line", {
      x1: edge,
      x2: edge,
      y1: top,
      y2: bottom,
      class: "trade-chart-liquidation",
    });
  }
  for (const { value, label } of levels) {
    shape("line", {
      x1: left,
      x2: right,
      y1: y(value),
      y2: y(value),
      class: value === 0 ? "trade-chart-grid zero" : "trade-chart-grid",
    });
    shape(
      "text",
      {
        x: left - 8,
        y: y(value) + 4,
        "text-anchor": "end",
        class: "trade-chart-label",
      },
      label,
    );
  }
  shape("line", {
    x1: x(inputs.currentPrice),
    x2: x(inputs.currentPrice),
    y1: top,
    y2: bottom,
    class: "trade-chart-entry",
  });
  shape("line", {
    x1: x(inputs.expectedPrice),
    x2: x(inputs.expectedPrice),
    y1: top,
    y2: bottom,
    class: "trade-chart-target",
  });
  const path = outcomes
    .map(
      (point, index) =>
        `${index ? "L" : "M"}${x(point.price).toFixed(2)},${y(point.pnl).toFixed(2)}`,
    )
    .join(" ");
  // Profit and loss meet at zero. Shade only the plotted, pre-liquidation prices.
  chart
    .querySelector("#trade-pnl-colors")!
    .setAttribute("gradientTransform", `translate(0 ${y(0)})`);
  shape("path", {
    d: `${path} V${y(0)} H${x(outcomes[0].price)} Z`,
    class: "trade-chart-area",
  });
  shape("path", { d: path, class: "trade-chart-line" });
  shape("circle", {
    cx: x(inputs.expectedPrice),
    cy: y(result.expected.pnl),
    r: 4,
    class: "trade-chart-point",
  });
  for (const [price, anchor] of [
    [low, "start"],
    [(low + high) / 2, "middle"],
    [high, "end"],
  ] as const) {
    shape(
      "text",
      {
        x: x(price),
        y: bottom + 20,
        "text-anchor": anchor,
        class: "trade-chart-label",
      },
      tick(price),
    );
  }
  const facts = {
    leverage: String(inputs.leverage),
    entry: quantity(inputs.currentPrice),
    expected: quantity(inputs.expectedPrice),
    quote,
  };
  chart.querySelector("desc")!.textContent = [
    inputs.direction === "long"
      ? t(
          "Estimated long profit and loss at {leverage} times leverage. Entry price {entry} {quote}, expected price {expected} {quote}.",
          facts,
        )
      : t(
          "Estimated short profit and loss at {leverage} times leverage. Entry price {entry} {quote}, expected price {expected} {quote}.",
          facts,
        ),
    liquidation === undefined
      ? t("No borrowing or liquidation in this example.")
      : t(
          "Estimated liquidation at {price} {quote}. The shaded area is past liquidation, where the forecast does not apply.",
          { price: quantity(liquidation), quote },
        ),
  ].join(" ");
}

export function mountTradeCalculator(
  container: HTMLElement | null,
  market?: CalculatorMarket,
) {
  if (!container) return () => {};
  const quote = market?.quote ?? "USDC";
  const controller = new AbortController();
  const find = <T extends Element>(selector: string) => {
    const node = container.querySelector<T>(selector);
    if (!node) throw new Error(`Missing calculator element: ${selector}`);
    return node;
  };
  const form = find<HTMLFormElement>("form");
  const margin = find<HTMLInputElement>('[name="margin"]');
  const entry = find<HTMLInputElement>('[name="entry"]');
  const target = find<HTMLInputElement>('[name="target"]');
  const leverage = find<HTMLInputElement>('[name="leverage"]');
  const value = find<HTMLOutputElement>("[data-leverage-value]");
  const forecast = find<HTMLElement>(".trade-forecast");
  const pnl = find<HTMLOutputElement>("[data-trade-pnl]");
  const returns = find<HTMLElement>("[data-trade-return]");
  const notional = find<HTMLElement>("[data-trade-notional]");
  const liquidation = find<HTMLElement>("[data-trade-liquidation]");
  const notice = find<HTMLElement>("[data-trade-notice]");
  const error = find<HTMLElement>(".trade-error");
  const chart = find<SVGSVGElement>("[data-trade-chart]");
  const ticks = [
    ...container.querySelectorAll<HTMLButtonElement>("[data-leverage]"),
  ];
  let expectedEdited = false;
  const direction = (): Direction =>
    find<HTMLInputElement>('[name="direction"]:checked').value === "short"
      ? "short"
      : "long";

  const update = () => {
    const side = direction();
    const max = maxLeverage[side];
    leverage.max = String(max);
    const selected = Math.min(leverage.valueAsNumber, max);
    leverage.valueAsNumber = selected;
    value.value = `${selected}×`;
    leverage.style.setProperty(
      "--leverage-fill",
      `${((selected - 1) / (max - 1)) * 100}%`,
    );
    for (const tick of ticks) {
      const step = Number(tick.dataset.leverage);
      tick.hidden = step > max || (side === "long" && !Number.isInteger(step));
      tick.setAttribute("aria-pressed", String(step === selected));
    }
    const values = [margin, entry, target].map((field) => {
      const parsed = parsePositive(field.value);
      field.setAttribute("aria-invalid", String(parsed === undefined));
      return parsed;
    });
    const estimate = values.every((parsed) => parsed !== undefined)
      ? estimateTrade({
          direction: side,
          marginValue: values[0]!,
          entryPrice: values[1]!,
          expectedPrice: values[2]!,
          leverage: selected,
          liquidationThreshold: market?.thresholds[side],
        })
      : undefined;
    error.hidden = Boolean(estimate);
    if (!estimate) {
      error.textContent =
        market && market.thresholds[side] === 0
          ? t("Aave gives {symbol} no borrowing power on this market.", {
              symbol: side === "long" ? market.base : quote,
            })
          : t("Enter a positive amount and prices to see your estimate.");
      for (const output of [pnl, returns, notional, liquidation])
        output.textContent = "—";
      forecast.dataset.tone = "neutral";
      notice.hidden = true;
      chart.setAttribute("hidden", "");
      return;
    }
    const { result, status } = estimate;
    const healthy = status === "ready";
    const gain =
      Math.abs(result.expected.pnl) <
      (quote === "USDC" ? 0.005 : result.marginValue * 1e-12)
        ? 0
        : result.expected.pnl;
    forecast.dataset.tone = healthy
      ? gain > 0
        ? "profit"
        : gain < 0
          ? "loss"
          : "neutral"
      : "risk";
    const magnitude =
      quote === "USDC"
        ? money.format(Math.abs(gain))
        : `${quantity(Math.abs(gain))} ${quote}`;
    pnl.value = healthy
      ? `${gain > 0 ? "+" : gain < 0 ? "−" : ""}${magnitude}`
      : "—";
    const percent =
      Math.abs(result.expected.returnOnMargin) < 0.0005
        ? 0
        : result.expected.returnOnMargin * 100;
    returns.textContent = healthy
      ? `${percent > 0 ? "+" : percent < 0 ? "−" : ""}${Math.abs(percent).toFixed(1)}%`
      : t("Liquidation risk");
    if (healthy)
      returns.textContent = t("{percent} on margin", {
        percent: returns.textContent,
      });
    notional.textContent = `${quantity(result.notional)} ${quote}`;
    liquidation.textContent =
      result.liquidationPrice === undefined
        ? t("None · no borrowing")
        : `${quantity(result.liquidationPrice)} ${quote}`;
    notice.hidden = healthy;
    notice.textContent =
      status === "unhealthy-at-entry"
        ? t(
            "This leverage starts below the liquidation threshold. Lower the leverage.",
          )
        : t(
            "Liquidation would happen before the expected price. This P&L forecast does not apply.",
          );
    drawChart(chart, estimate, quote);
  };

  form.addEventListener("submit", (event) => event.preventDefault(), {
    signal: controller.signal,
  });
  form.addEventListener(
    "input",
    (event) => {
      if (event.target === target) expectedEdited = true;
      if (
        !expectedEdited &&
        (event.target === entry ||
          (event.target as HTMLInputElement).name === "direction")
      ) {
        const price = parsePositive(entry.value);
        if (price !== undefined)
          target.value = expectedPrice(price, direction());
      }
      update();
    },
    { signal: controller.signal },
  );
  for (const tick of ticks)
    tick.addEventListener(
      "click",
      () => {
        leverage.value = tick.dataset.leverage!;
        update();
      },
      { signal: controller.signal },
    );
  update();
  return () => controller.abort();
}
