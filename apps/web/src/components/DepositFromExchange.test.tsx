import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import mock from "../../test-support/sepolia-config.json";
import type { DepositAddress } from "@seal-pool/sdk";
import type { Config } from "../types";
import type { DepositSweepStatus } from "../exchange-deposit";
import { depositRiskNotices } from "../deposit-risk";
import {
  DepositFromExchange,
  ExchangeDepositAddress,
  DepositAddressProgress,
  depositAddressPosition,
} from "./DepositFromExchange";
import { validateConfig } from "../config";

const config = validateConfig(mock);
const position = (symbol: string) =>
  config.walletDeployment!.positions.find(
    (p) => p.symbol === symbol && p.mode === "aave",
  )!;
const render = (
  props: Partial<Parameters<typeof DepositFromExchange>[0]> = {},
) =>
  renderToStaticMarkup(
    <DepositFromExchange
      config={config}
      position={position("USDC")}
      {...props}
    />,
  );

describe("a deposit address", () => {
  it("asks for an account first", () => {
    const html = render({ openAccount: () => {} });
    expect(html).toContain("Open your account to get a deposit address.");
    expect(html).toContain("Open account</button>");
  });

  it("says why, instead of hiding, when the token has no fee schedule", () => {
    expect(render({ position: position("WBTC") })).toContain(
      "Choose USDC, USDT, WETH or DAI for a new deposit address on this network.",
    );
  });

  it("says why, instead of hiding, when the deployment has no deposit-address contract", () => {
    const html = render({
      config: {
        ...config,
        walletDeployment: { ...config.walletDeployment!, depositAddresses: undefined },
      },
    });
    expect(html).toContain("this deployment has no deposit-address contract");
    expect(html).not.toContain("<button");
  });

  it("pays into the idle position of the asset", () => {
    for (const symbol of ["USDC", "WETH"])
      expect(depositAddressPosition(config, symbol)).toMatchObject({
        symbol,
        mode: "idle",
      });
  });
});

describe("the relayer's sweep of the address", () => {
  const usdc = position("USDC");
  const address = {
    address: `0x${"ab".repeat(20)}`,
  } as unknown as DepositAddress;
  const line = (
    status?: Partial<DepositSweepStatus>,
    extra: {
      problem?: string;
      since?: number;
      observed?: bigint;
      previous?: boolean;
      presentedStep?: number;
    } = {},
  ) =>
    renderToStaticMarkup(
      <DepositAddressProgress
        view={{
          address,
          ...extra,
          ...(status
            ? {
                status: {
                  address: address.address,
                  state: "watching",
                  expiresAt: 1,
                  sweeps: 0,
                  ...status,
                },
              }
            : {}),
        }}
        position={usdc}
        chainId={11155111}
        observed={extra.observed}
        previous={extra.previous}
        presentedStep={extra.presentedStep}
      />,
    );

  it("follows the deposit from waiting to the private balance", () => {
    expect(line()).toContain("Registering deposit address…");
    expect(line()).not.toContain("review-step-spin");
    const watching = line({ state: "watching" });
    expect(watching).toContain("Waiting for transfer");
    expect(watching).not.toContain("Transfer Detected");
    expect(watching).not.toContain("review-step-spin");
    const received = line({
      state: "received",
      amount: 800_000_000n,
      fee: 3_000_000n,
    });
    expect(received).toContain("Received 800 USDC.");
    expect(received).toContain('data-state="received"');
    expect(received.match(/<li data-state="\w+"/g)).toEqual([
      '<li data-state="done"',
      '<li data-state="running"',
      '<li data-state="waiting"',
    ]);
    const detecting = line(
      { state: "received", amount: 800_000_000n },
      { presentedStep: 0 },
    );
    expect(detecting).toContain("Transfer Detected");
    expect(detecting.match(/<li data-state="\w+"/g)).toEqual([
      '<li data-state="running"',
      '<li data-state="waiting"',
      '<li data-state="waiting"',
    ]);
    const hash = `0x${"cd".repeat(32)}`;
    const sweeping = line({
      state: "sweeping",
      amount: 800_000_000n,
      transactionHash: hash,
    });
    expect(sweeping).toContain(
      `href="https://sepolia.etherscan.io/tx/${hash}"`,
    );
    expect(sweeping).toContain("Sweep transaction");
    expect(sweeping).toContain("Sweep submitted");
    expect(sweeping.match(/<li data-state="\w+"/g)).toEqual([
      '<li data-state="done"',
      '<li data-state="done"',
      '<li data-state="running"',
    ]);
    const swept = line({
      state: "swept",
      sweptBy: "relayer",
      amount: 800_000_000n,
      fee: 3_000_000n,
      transactionHash: hash,
    });
    expect(swept).toContain("797 USDC credited · 3 USDC relay fee");
    expect(swept.match(/<li data-state="done"/g)).toHaveLength(3);
    // Swept by someone else: no transaction of the relayer's to show.
    expect(line({ state: "swept", sweptBy: "other" })).not.toContain("href=");
    expect(line({ state: "failed" })).toContain('<li data-state="failed"');
  });

  it("keeps a confirmed sweep visible after reopening the view", () => {
    const swept = { state: "swept", sweptBy: "relayer", sweeps: 1 } as const;
    expect(line(swept, { since: 1 })).toContain("Sweep confirmed");
    expect(line(swept, { observed: 50_000_000n })).toContain(
      "Received 50 USDC.",
    );
    expect(line(swept, { since: 0, observed: 50_000_000n })).toContain(
      "Sweep confirmed",
    );
    const previous = line(swept, { previous: true });
    expect(previous).toContain("Previous deposit");
    expect(previous.match(/<li data-state="done"/g)).toHaveLength(1);
    const confirming = line(
      { state: "sweeping", amount: 50_000_000n },
      { previous: true },
    );
    expect(confirming).toContain("Waiting for confirmation");
    expect(confirming).toContain("Received 50 USDC.");
    expect(confirming.match(/<li data-state=/g)).toHaveLength(1);
  });

  it("shows when the relayer can't be asked to watch", () => {
    const html = line(undefined, {
      problem: "The relayer couldn’t be asked to watch this address.",
    });
    expect(html).toContain(
      "The relayer couldn’t be asked to watch this address.",
    );
    expect(html).toContain('data-state="problem"');
  });
});

const testnet = validateConfig(mock);
const testPosition = testnet.walletDeployment!.positions[0];
const address = "0x1234567890123456789012345678901234567890";
const renderAddress = (config: Config, mode: "idle" | "aave" = "idle") =>
  renderToStaticMarkup(
    <ExchangeDepositAddress
      address={address}
      config={config}
      position={{ ...testPosition, mode }}
    />,
  )
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

it("says what to send and on which network", () => {
  expect(renderAddress(testnet)).toBe(
    `Send test USDC on Sepolia to this address Preparing the QR code… ${address} Copy address Copied`,
  );
  expect(renderAddress(testnet, "aave")).toContain(
    "Your assets will earn variable Aave yield.",
  );
});

it.each(["USDC", "USDT", "EURC"])(
  "warns about issuer controls for %s",
  (symbol) => {
    const config = { ...testnet, chainId: 1 };
    expect(depositRiskNotices(config, { symbol })[1]).toContain(
      "idle withdrawals",
    );
    expect(depositRiskNotices(testnet, { symbol })).toEqual([]);
  },
);
it.each(["ETH", "WETH", "wstETH", "WBTC"])(
  "shows only the general notice for %s",
  (symbol) => {
    expect(
      depositRiskNotices({ ...testnet, chainId: 1 }, { symbol }),
    ).toHaveLength(1);
  },
);
it.each([1, 8453])(
  "shows the loss notice before a mainnet QR code on chain %i",
  (chainId) => {
    const text = renderAddress({ ...testnet, chainId });
    expect(text).toContain(
      "SEAL is provided as is, without warranty. You could lose all your funds. SEAL will not reimburse losses. Issuers can freeze USDC, USDT and EURC. If an issuer blocks the pool, idle withdrawals of that token can stop. Preparing the QR code",
    );
  },
);

it.each([
  { chainId: 84532 },
  { chainId: 1, local: true },
  { chainId: 8453, preview: true },
  { chainId: 1, fork: { blockNumber: 1, blockHash: "0x01" } },
])("omits the mainnet notice for simulated and test deposits %j", (network) => {
  expect(renderAddress({ ...testnet, ...network })).not.toContain("without warranty");
});

it("speaks of exchange withdrawals only when Ethereum mainnet enables them", () => {
  const mainnet = { ...testnet, chainId: 1 };
  expect(renderAddress(mainnet)).toContain(
    "Send USDC on Ethereum to this address",
  );
  expect(
    renderAddress({
      ...mainnet,
      walletDeployment: { ...mainnet.walletDeployment!, mainnetExchangeDeposits: true },
    }),
  ).toContain("Send or withdraw USDC on Ethereum to this address");
});

it("identifies the local chain by ID in the sending instructions", () => {
  expect(renderAddress({ ...testnet, local: true, chainId: 31337 })).toContain(
    "Send test USDC on Localhost · Ethereum (chain ID 31337) to this address",
  );
});

it.each([undefined, true] as const)(
  "disables exchange deposits into Aave on Ethereum with exchange opt-in %s",
  (enabled) => {
    const html = render({
      config: {
        ...testnet,
        chainId: 1,
        walletDeployment: {
          ...testnet.walletDeployment!,
          mainnetExchangeDeposits: enabled,
        },
      },
      position: position("USDC"),
    });
    expect(html).toContain("Ethereum deposit addresses require idle custody.");
    expect(html).not.toContain("Copy address");
  },
);

it("does not advertise exchange opt-in on a testnet", () => {
    expect(validateConfig(mock).walletDeployment?.mainnetExchangeDeposits).toBeUndefined();
  });
