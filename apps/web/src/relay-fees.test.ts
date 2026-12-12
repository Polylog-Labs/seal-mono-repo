import { expect, it } from "vitest";
import { validateRelayNetworkCost, type RelayQuote } from "./batch";

const current: NonNullable<RelayQuote["networkCost"]> = {
  executionWei: "1000",
  l1DataWei: "100",
  operatorWei: "10",
  totalWei: "1110",
  blockNumber: 42,
  blockHash: `0x${"ab".repeat(32)}`,
  pricing: "network-budget-plus-service",
  priceHeadroomBps: 10000,
  serviceMarkupBps: 1000,
  serviceWei: "111",
  minimumUsdMicros: 0,
};

it("accepts the disclosed gas-plus-10% service quote", () => {
  expect(() => validateRelayNetworkCost(current)).not.toThrow();
  expect(() =>
    validateRelayNetworkCost({
      ...current,
      serviceWei: "120",
      minimumUsdMicros: 10000,
    }),
  ).not.toThrow();
});
it("rejects hidden, inconsistent, malformed or missing execution service charges", () => {
  for (const override of [
    { serviceMarkupBps: undefined },
    { serviceMarkupBps: 10001 },
    { serviceWei: undefined },
    { serviceWei: "-1" },
    { serviceWei: "01" },
    { serviceWei: "110" },
    { serviceWei: "112" },
    { minimumUsdMicros: -1 },
    { minimumUsdMicros: 1000001 },
    { minimumUsdMicros: 0.5 },
    { totalWei: "1111" },
  ])
    expect(() =>
      validateRelayNetworkCost({ ...current, ...override }),
    ).toThrow();
});
it("rejects the retired service-free network-budget quote type", () => {
  const serviceFree = {
    serviceMarkupBps: undefined,
    serviceWei: undefined,
    minimumUsdMicros: undefined,
  };
  for (const retired of [serviceFree, {}])
    expect(() =>
      validateRelayNetworkCost({
        ...current,
        ...retired,
        pricing: "network-budget",
      } as unknown as typeof current),
    ).toThrow("network cost disclosure");
});

it("validates USDC quotes and rejects incomplete or untrusted conversions", () => {
  const priced = {
    ...current,
    serviceMarkupBps: 2500,
    serviceWei: "278",
    minimumProfitWei: "0",
    usdcAmount: "625000",
    estimatedUsdc: "500000",
    feeTokenAmount: "125000000000000",
    priceSource: "coingecko-test-reference",
    priceUpdatedAt: Math.floor(Date.now() / 1000),
  };
  expect(() => validateRelayNetworkCost(priced)).not.toThrow();
  for (const invalid of [
    { usdcAmount: "0" },
    { estimatedUsdc: "-1" },
    { feeTokenAmount: undefined },
    { priceSource: "client-price" },
    { priceUpdatedAt: 0 },
    { estimatedUsdc: "625001" },
  ]) {
    expect(() => validateRelayNetworkCost({ ...priced, ...invalid })).toThrow();
  }
});
