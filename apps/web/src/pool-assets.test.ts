import { expect, it } from "vitest";
import base from "../../../config/base/mainnet-config.json";
import ethereum from "../../../config/ethereum/mainnet-config.json";
import sepolia from "../test-support/fork-deployment";
import { validateConfig } from "./config";
import { poolAssetGroups } from "./pool-assets";

const pending = { vaults: {}, fetchedAt: 0 };

it.each([ethereum, base])(
  "groups the idle wrapper only on the Pool page for chain $chainId",
  (record) => {
    const config = validateConfig(record);
    const original = config.tokens.map((token) => token.symbol);
    const weth = config.tokens.find((token) => token.symbol === "WETH")!;
    const rows = poolAssetGroups(config, pending);
    expect(rows.map(({ token }) => token.symbol)).toEqual(
      original.filter((symbol) => symbol !== "WETH"),
    );
    expect(rows.every((row) => row.idleWeth === undefined)).toBe(true);

    const funded = poolAssetGroups(config, {
      vaults: { [weth.vault]: { assets: 1n, feeBPS: 0, apr: 0 } },
      fetchedAt: 1,
    });
    expect(funded.filter((row) => row.idleWeth)).toMatchObject([
      { token: { symbol: "ETH" }, idleWeth: "< 0.000001 WETH" },
    ]);
    expect(config.tokens.map((token) => token.symbol)).toEqual(original);
    expect(config.tokens).toContain(weth);
  },
);

it("keeps WETH in the summary on deployments without native ETH", () => {
  expect(poolAssetGroups(sepolia, pending).map(({ token }) => token)).toEqual(
    sepolia.tokens,
  );
});

it("does not group an unrelated token named WETH", () => {
  const config = validateConfig(base);
  const other = {
    ...config,
    sealPool: { ...config.sealPool!, weth: config.pool },
  };
  expect(poolAssetGroups(other, pending).map(({ token }) => token)).toEqual(
    config.tokens,
  );
});
