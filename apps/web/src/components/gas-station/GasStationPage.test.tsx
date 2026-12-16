import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GasStationView, type GasStationViewProps } from "./GasStationPage";
import {
  claimMeasurement,
  calldataKey,
  formatGas,
  formatEth,
  gasRows,
  parseRelayerMarkup,
  type BaseFees,
  type EthereumFees,
} from "../../gas-station/gas-station";

const GWEI = 10n ** 9n;
const ethereum: EthereumFees = {
  block: 23_456_789,
  baseFee: 4n * GWEI,
  priorityFee: GWEI,
  price: 5n * GWEI,
};
const base: BaseFees = {
  block: 34_567_890,
  gasPrice: 6_000_000n,
  l1Fees: Object.fromEntries(
    [
      claimMeasurement(),
      ...gasRows().flatMap((r) => [r.gas, ...(r.relay ? [r.relay.gas] : [])]),
    ].map((m) => [calldataKey(m.calldata), 2_000_000_000n]),
  ),
  operator: { constant: 0n, perMillion: 0n },
};
const render = (overrides: Partial<GasStationViewProps> = {}) =>
  renderToStaticMarkup(
    <GasStationView
      ethereum={{ state: "ok", value: ethereum, receivedAt: 1 }}
      base={{ state: "ok", value: base, receivedAt: 1 }}
      relayer={parseRelayerMarkup({ pricing: { serviceMarkupBps: 1000 } })}
      relayerConfigured
      ethUsd={3000}
      priceSource="binance"
      token={{ symbol: "USDC", decimals: 6, usd: 1 }}
      usdc={{ symbol: "USDC", decimals: 6, usd: 1 }}
      tokens={["USDC", "WETH"]}
      onToken={() => {}}
      testnet={false}
      hosts={{
        ethereum: "ethereum-rpc.publicnode.com",
        base: "mainnet.base.org",
      }}
      refreshing={false}
      refresh={() => {}}
      {...overrides}
    />,
  );
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

it("renders one row per action from measured-gas.json", () => {
  const html = render();
  const rows = gasRows();
  expect(html.match(/<tr>/g)).toHaveLength(rows.length + 1);
  for (const row of rows) {
    expect(html).toContain(row.label.replace("↔", "↔"));
    expect(html).toContain(formatGas(row.gas.gas));
    if (row.oneNote && row.oneNote.gas !== row.gas.gas)
      expect(html).toContain(`1 note: ${formatGas(row.oneNote.gas)}`);
  }
  const page = text(html);
  expect(page).toContain("Ethereum as of block 23,456,789");
  expect(page).toContain("Base as of block 34,567,890");
  expect(page).toContain(
    "Relayers set their own fees. The SEAL relayer charges 10% above the actual cost to submit, as a margin for error.",
  );
  expect(page).toContain(
    "Worst-case estimates for right now, paid from your balance in USDC, no ETH needed",
  );
  expect(page).toContain("the review screen simulates your exact transaction");
  expect(page).toContain(
    "When a relayer submits for you, it pays the gas and the relay fee covers it",
  );
  expect(page).toContain("with the gas taken 15% above the measurement");
  expect(page).toContain(
    "RPC providers (ethereum-rpc.publicnode.com and mainnet.base.org), Binance and the relayer see these requests and your IP address",
  );
  // ETH first, then USD: a send at 5 gwei.
  const send = rows.find((r) => r.id === "send")!;
  expect(page).toContain(formatEth(BigInt(send.gas.gas) * 5_000_000_000n));
});

it("shows the relayer's own markup: a 5% relayer is labelled 5%", () => {
  const page = text(
    render({
      relayer: parseRelayerMarkup({ pricing: { serviceMarkupBps: 500 } }),
    }),
  );
  expect(page).toContain(
    "The SEAL relayer charges 5% above the actual cost to submit, as a margin for error.",
  );
  expect(page).toContain("Relayer markup 5%");
  expect(page).not.toContain("charges 10%");
});

it("says when the relayer's markup is unknown and assumes 10%", () => {
  const page = text(render({ relayer: parseRelayerMarkup(undefined) }));
  expect(page).toContain("relayer's markup unavailable, assuming 10%");
  expect(page).toContain(
    "charges 10% above the actual cost to submit, as a margin for error",
  );
});

it("labels per-action markups when the relayer's differ", () => {
  const page = text(
    render({
      relayer: parseRelayerMarkup({
        pricing: { serviceMarkupBps: 1000, operations: { transfer: 500 } },
      }),
    }),
  );
  expect(page).toContain(
    "The SEAL relayer charges a per-action margin above the actual cost to submit, as a margin for error.",
  );
  expect(page).toContain("· +5%");
});

it("shows unavailable fees as unavailable, never a number", () => {
  const html = render({
    ethereum: {
      state: "unavailable",
      reason: "This RPC is not Ethereum mainnet",
    },
    base: { state: "unavailable", reason: "RPC unreachable" },
  });
  const page = text(html);
  expect(page).toContain(
    "This RPC is not Ethereum mainnet. No estimate is shown.",
  );
  expect(page).toContain("Ethereum unavailable · Base unavailable");
  expect(page).not.toMatch(/\d ETH/);
  expect(page).not.toMatch(/\d USDC/);
  expect(html.match(/Unavailable/g)!.length).toBeGreaterThanOrEqual(
    gasRows().length * 2,
  );
});

it("prices nothing in USD without a price, and keeps the ETH amount", () => {
  const page = text(
    render({ ethUsd: undefined, token: { symbol: "USDC", decimals: 6 } }),
  );
  expect(page).toContain("USD unavailable");
  expect(page).toContain("price unavailable");
  expect(page).not.toContain("$");
});

it("says that a test network's app shows mainnet and Base prices", () => {
  expect(text(render({ testnet: true }))).toContain(
    "This app is on a test network. These are Ethereum mainnet and Base prices.",
  );
});

it("shows the fee in another token beside its USDC value", () => {
  const page = text(
    render({ token: { symbol: "WETH", decimals: 18, usd: 3000 } }),
  );
  expect(page).toContain("paid from your balance in WETH");
  expect(page).toMatch(/\d WETH/);
  expect(page).toMatch(/≈ [\d.,]+ USDC/);
});
