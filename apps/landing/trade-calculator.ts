import { t } from "../shared/i18n/core.ts";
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
}

export interface TradeEstimate {
  inputs: CalculatorInputs;
  result: CalculatorResult;
  status: "ready" | "unhealthy-at-entry" | "liquidation-before-target";
}

/** The margin value is entered in USDC; a long's margin is held in WETH. */
export function estimateTrade(
  scenario: TradeScenario,
): TradeEstimate | undefined {
  const { direction, marginValue, entryPrice, expectedPrice, leverage } =
    scenario;
  if (
    !["long", "short"].includes(direction) ||
    !Number.isFinite(marginValue) ||
    marginValue <= 0 ||
    (direction === "short" && leverage > 4)
  )
    return;
  const inputs: CalculatorInputs = {
    direction,
    margin: direction === "long" ? marginValue / entryPrice : marginValue,
    currentPrice: entryPrice,
    expectedPrice,
    leverage,
    liquidationThreshold:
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
const signedMoney = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${money.format(Math.abs(value))}`;

/** Plot the pre-liquidation estimates; the shaded region does not forecast an exit. */
function drawChart(chart: SVGSVGElement, { inputs, result }: TradeEstimate) {
  chart.querySelector("g")?.remove();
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
  const left = 52,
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
  for (const value of [minimum, 0, maximum]) {
    if (value === 0 && (minimum === 0 || maximum === 0)) continue;
    shape("line", {
      x1: left,
      x2: right,
      y1: y(value),
      y2: y(value),
      class: "trade-chart-grid",
    });
    shape(
      "text",
      {
        x: left - 8,
        y: y(value) + 4,
        "text-anchor": "end",
        class: "trade-chart-label",
      },
      `${value < 0 ? "−" : ""}$${compact.format(Math.abs(value))}`,
    );
  }
  // A zero line is always present, including positions with no losses in the plot.
  if (minimum === 0 || maximum === 0) {
    shape("line", {
      x1: left,
      x2: right,
      y1: y(0),
      y2: y(0),
      class: "trade-chart-grid",
    });
    shape(
      "text",
      {
        x: left - 8,
        y: y(0) + 4,
        "text-anchor": "end",
        class: "trade-chart-label",
      },
      "$0",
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
  shape("path", { d: path, class: "trade-chart-line" });
  if (!result.expected.liquidated) {
    shape("circle", {
      cx: x(inputs.expectedPrice),
      cy: y(result.expected.pnl),
      r: 4,
      class: "trade-chart-point",
    });
  }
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
      compact.format(price),
    );
  }
  const facts = {
    leverage: String(inputs.leverage),
    entry: amount.format(inputs.currentPrice),
    expected: amount.format(inputs.expectedPrice),
  };
  chart.querySelector("desc")!.textContent = [
    inputs.direction === "long"
      ? t(
          "Estimated long profit and loss at {leverage} times leverage. Entry price {entry} USDC, expected price {expected} USDC.",
          facts,
        )
      : t(
          "Estimated short profit and loss at {leverage} times leverage. Entry price {entry} USDC, expected price {expected} USDC.",
          facts,
        ),
    liquidation === undefined
      ? t("No borrowing or liquidation in this example.")
      : t(
          "Estimated liquidation at {price} USDC. The shaded area is past liquidation, where the forecast does not apply.",
          { price: amount.format(liquidation) },
        ),
  ].join(" ");
}

export function mountTradeCalculator(container: HTMLElement | null) {
  if (!container) return () => {};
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
    leverage.max = side === "long" ? "5" : "4";
    leverage.value = String(
      Math.min(Number(leverage.value), Number(leverage.max)),
    );
    value.value = `${Number(leverage.value).toFixed(1).replace(/\.0$/, "")}×`;
    leverage.style.setProperty(
      "--leverage-fill",
      `${((Number(leverage.value) - 1) / (Number(leverage.max) - 1)) * 100}%`,
    );
    for (const tick of ticks) {
      tick.hidden = Number(tick.dataset.leverage) > Number(leverage.max);
      tick.setAttribute(
        "aria-pressed",
        String(
          Math.abs(Number(tick.dataset.leverage) - Number(leverage.value)) <
            0.05,
        ),
      );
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
          leverage: Number(leverage.value),
        })
      : undefined;
    error.hidden = Boolean(estimate);
    if (!estimate) {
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
      Math.abs(result.expected.pnl) < 0.005 ? 0 : result.expected.pnl;
    forecast.dataset.tone = healthy
      ? gain > 0
        ? "profit"
        : gain < 0
          ? "loss"
          : "neutral"
      : "risk";
    pnl.value = healthy ? signedMoney(gain) : "—";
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
    notional.textContent = `${amount.format(result.notional)} USDC`;
    liquidation.textContent =
      result.liquidationPrice === undefined
        ? t("None · no borrowing")
        : `${amount.format(result.liquidationPrice)} USDC`;
    notice.hidden = healthy;
    notice.textContent =
      status === "unhealthy-at-entry"
        ? t(
            "This leverage starts below the liquidation threshold. Lower the leverage.",
          )
        : t(
            "Liquidation would happen before the expected price. This P&L forecast does not apply.",
          );
    drawChart(chart, estimate);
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
          target.value = String(
            Number(
              (price * (direction() === "long" ? 1.2 : 0.8)).toPrecision(12),
            ),
          );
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
