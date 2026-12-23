import { expect, it } from "vitest";
import { id, ZeroAddress } from "ethers";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { checkGasQuote, paymentNonce, sponsoredCost } from "./sponsorship";
import type { MarginGasQuote } from "@seal-pool/sdk/stark";
import type { MarginDeployment } from "../../../shared/margin-markets";

it("rounds the 10% charge up to micro-USDC and binds the executor and exact opening", () => {
  expect(sponsoredCost(1_000000n)).toBe(1_100000n);
  expect(sponsoredCost(1_000001n)).toBe(1_100002n);
  const { WETH, USDC } = testMarket().network;
  const nonce = paymentNonce(WETH, id("open"));
  expect(paymentNonce(USDC, id("open"))).not.toBe(nonce);
  expect(paymentNonce(WETH, id("different"))).not.toBe(nonce);
});

it("checks the signed quote against local gas, Aave prices, deployment, payer and expiry", () => {
  const market = testMarket();
  const { USDC, WETH, wstETH } = market.network;
  const request = {
    payer: WETH,
    openingHash: id("opening"),
    gas: 1_300_000,
    size: 2100,
  };
  const deployment: MarginDeployment = {
    sponsor: wstETH,
    open: true,
    poolAdapter: WETH,
    walletAdapter: USDC,
    fees: ZeroAddress,
    codeHashes: {},
    fromBlock: 1,
    creationTxs: [],
  };
  const q: MarginGasQuote = {
    ...request,
    chainId: "1",
    sponsor: wstETH,
    usdc: USDC,
    executor: USDC,
    networkWei: "1000000000000000",
    networkUsdc: "2000000",
    fee: "2200000",
    expiresAt: 120,
    signature: "",
  };
  const validate = (patch: Partial<MarginGasQuote>) =>
    checkGasQuote(
      { ...q, ...patch },
      request,
      1,
      deployment,
      market,
      10n ** 15n,
      50,
    );
  expect(validate({})).toEqual({
    networkUsdc: 2_000000n,
    fee: 2_200000n,
    expiresAt: 120,
  });
  for (const change of [
    { chainId: "8453" },
    { sponsor: USDC },
    { usdc: WETH },
    { payer: USDC },
    { gas: 2 },
    { size: 2 },
    { openingHash: id("other") },
    { networkWei: "1000000000000001" },
    { fee: "2200001" },
    { networkUsdc: "3000000", fee: "3300000" },
    { networkUsdc: "-1" },
    { expiresAt: 50 },
    { expiresAt: 600 },
  ])
    expect(() => validate(change)).toThrow();
});
