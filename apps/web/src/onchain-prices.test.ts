import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AbiCoder,
  JsonRpcProvider,
  ZeroAddress,
  id,
  type Provider,
} from "ethers";
import sepolia from "../test-support/sepolia-config.json";
import profile from "../../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json";
import manifest from "../../../seal-pool/packages/contracts/deployments/ethereum-assets.json";
import {
  ethereumFeeds,
  readOnchainPrices,
  readOnchainQuotes,
  refused,
} from "./onchain-prices";
import {
  FAST_PRICES_KEY,
  PRICE_SOURCE_KEY,
  fastPricesEnabled,
  priceSource,
  setPriceSource,
} from "./price-preferences";
import type { Config } from "./types";

const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string) => id(signature).slice(0, 10);
const NOW = Date.UTC(2026, 10, 23, 12);
const aavePool = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2";
const oracle = "0x54586bE62E3c3580375aE3723C145253060Ca0C2";
const mainnet = {
  ...sepolia,
  chainId: 1,
  sealPool: {
    ...sepolia.sealPool,
    weth: manifest.tokens.find((token) => token.symbol === "WETH")!.address,
  },
  aavePool,
  tokens: manifest.tokens.map((token) => ({
    ...token,
    mode: undefined,
    stablecoin: ["USDC", "USDT", "DAI", "PYUSD"].includes(token.symbol),
  })),
} as unknown as Config;

/** An RPC that answers Chainlink rounds and Aave oracle prices, and records calls. */
function chain(
  rounds: Record<string, { answer: bigint; age?: number } | "revert">,
  aave: Record<string, bigint> = {},
) {
  const calls: string[] = [];
  const provider = {
    call: async ({ to, data }: { to: string; data: string }) => {
      const target = to.toLowerCase();
      calls.push(`${target}:${data.slice(0, 10)}`);
      if (data.startsWith(selector("latestRoundData()"))) {
        const round = rounds[target];
        if (!round || round === "revert") throw new Error("execution reverted");
        const updated = BigInt(Math.floor(NOW / 1000) - (round.age ?? 60));
        return coder.encode(
          ["uint80", "int256", "uint256", "uint256", "uint80"],
          [1n, round.answer, updated, updated, 1n],
        );
      }
      if (data.startsWith(selector("ADDRESSES_PROVIDER()")))
        return coder.encode(["address"], [aavePool]);
      if (data.startsWith(selector("getPriceOracle()")))
        return coder.encode(["address"], [oracle]);
      if (data.startsWith(selector("getAssetPrice(address)"))) {
        const [asset] = coder.decode(["address"], "0x" + data.slice(10));
        const price = aave[String(asset).toLowerCase()];
        if (price === undefined) throw new Error("execution reverted");
        return coder.encode(["uint256"], [price]);
      }
      throw new Error("unexpected call");
    },
  } as unknown as Provider;
  return { provider, calls };
}
const feed = (symbol: string) =>
  ethereumFeeds()[
    manifest.tokens
      .find((token) => token.symbol === symbol)!
      .address.toLowerCase()
  ];
const address = (symbol: string) =>
  manifest.tokens
    .find((token) => token.symbol === symbol)!
    .address.toLowerCase();

it("prices Ethereum assets from Chainlink feeds, XAUT from XAU/USD, the rest from Aave", async () => {
  const [wbtcBtc, btcUsd] = feed("WBTC");
  const { provider } = chain(
    {
      [feed("WETH")[0].address.toLowerCase()]: { answer: 2400_00000000n },
      [feed("USDC")[0].address.toLowerCase()]: { answer: 99_990000n },
      [wbtcBtc.address.toLowerCase()]: { answer: 99_800000n },
      [btcUsd.address.toLowerCase()]: { answer: 80000_00000000n },
      // Gold is two days old after a weekend, within its allowance.
      [feed("XAUT")[0].address.toLowerCase()]: {
        answer: 3650_00000000n,
        age: 2 * 86400,
      },
      // A stale USDT feed is ignored; Aave's oracle answers instead.
      [feed("USDT")[0].address.toLowerCase()]: {
        answer: 1_00000000n,
        age: 3 * 86400,
      },
    },
    {
      [address("USDT")]: 99_900000n,
      [address("DAI")]: 1_00020000n,
      [address("wstETH")]: 2900_00000000n,
    },
  );
  const prices = await readOnchainPrices(mainnet, provider, NOW);
  expect(prices.WETH).toEqual({ usd: 2400, updatedAt: NOW, source: "onchain" });
  expect(prices.USDC?.usd).toBeCloseTo(0.9999);
  expect(prices.WBTC?.usd).toBeCloseTo(79840);
  expect(prices.XAUT?.usd).toBe(3650);
  expect(prices.USDT?.usd).toBeCloseTo(0.999);
  expect(prices.DAI?.usd).toBeCloseTo(1.0002);
  // wstETH's own feed reverted here; Aave still prices it.
  expect(prices.wstETH?.usd).toBe(2900);
  // No on-chain price at all: a USD stablecoin falls back to $1, others stay unknown.
  expect(prices.PYUSD?.usd).toBe(1);
  expect(prices.EURC).toBeUndefined();
});

it("reads the deployment's Aave oracle on Sepolia mock markets", async () => {
  const config = sepolia as unknown as Config;
  const weth = config.tokens.find((token) => token.symbol === "WETH")!;
  const { provider, calls } = chain(
    {},
    { [weth.address.toLowerCase()]: 3000_00000000n },
  );
  const prices = await readOnchainPrices(config, provider, NOW);
  expect(prices.WETH?.usd).toBe(3000);
  expect(prices.WBTC).toBeUndefined();
  // No Chainlink reads off Ethereum.
  expect(
    calls.some((call) => call.endsWith(selector("latestRoundData()"))),
  ).toBe(false);
});

it("prices both Sepolia ETH forms and the mintable launch assets on their own oracles", async () => {
  const wrapped = profile.assets.find((a) => a.symbol === "WETH")!;
  const minted = profile.assets.filter((a) => a.testOracle);
  const config = {
    ...sepolia,
    sealPool: { ...sepolia.sealPool, weth: wrapped.address },
    tokens: [wrapped, ...minted, { symbol: "ETH", address: ZeroAddress }],
  } as unknown as Config;
  const { provider, calls } = chain(
    {},
    {
      [profile.mockAave.priceWeth.toLowerCase()]: 4000_00000000n,
      ...Object.fromEntries(
        minted.map((a) => [
          a.address.toLowerCase(),
          a.symbol === "EURC" ? 111111111n : 5000_00000000n,
        ]),
      ),
    },
  );
  const prices = await readOnchainPrices(config, provider, NOW);
  expect(prices.ETH?.usd).toBe(4000);
  expect(prices.WETH).toEqual(prices.ETH);
  expect(prices.EURC?.usd).toBeCloseTo(1.11111111);
  expect(prices.wstETH?.usd).toBe(5000);
  expect(
    calls.filter((call) =>
      call.startsWith(profile.mockAave.testOracle.toLowerCase()),
    ),
  ).toHaveLength(2);
});

it.each([mainnet, sepolia as unknown as Config])(
  "prices the native ETH position using wrapped ETH on chain $chainId",
  async (deployment) => {
    const weth = deployment.tokens.find((t) => t.symbol === "WETH")!;
    const eth = { ...weth, symbol: "ETH" as const, address: ZeroAddress };
    const { provider } = chain(
      {},
      {
        [ZeroAddress]: 100_000_000n,
        [weth.address.toLowerCase()]: 2400_00000000n,
      },
    );
    const { prices } = await readOnchainQuotes(
      { ...deployment, tokens: [...deployment.tokens, eth] },
      provider,
      NOW,
    );
    expect(prices.ETH?.usd).toBe(2400);
    expect(prices.ETH).toEqual(prices.WETH);
  },
);

it("names the tokens the chain has no price for, but not reads that failed on the way", async () => {
  const config = sepolia as unknown as Config;
  const weth = config.tokens.find((token) => token.symbol === "WETH")!;
  const { provider } = chain(
    {},
    { [weth.address.toLowerCase()]: 3000_00000000n },
  );
  const { prices, unlisted } = await readOnchainQuotes(config, provider, NOW);
  expect(prices.WETH?.usd).toBe(3000);
  // The oracle reverts for them, and they are no USD stablecoin.
  expect(unlisted.sort()).toEqual(
    config.tokens
      .filter((token) => !token.stablecoin && token.symbol !== "WETH")
      .map((token) => token.symbol)
      .sort(),
  );
  expect(unlisted).toContain("WBTC");
  // A node that doesn't answer is no verdict on any token.
  const down = {
    call: async () => {
      throw new Error("request timeout");
    },
  } as unknown as Provider;
  const offline = await readOnchainQuotes(config, down, NOW);
  expect(offline.unlisted).toEqual([]);
  expect(offline.prices.USDC?.usd).toBe(1);
  expect(offline.prices.WETH).toBeUndefined();
});

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { dispatchEvent: () => true });
  vi.stubGlobal("location", { hostname: "sealpool.app" });
});
afterEach(() => vi.unstubAllGlobals());

it("defaults to on-chain prices on every host: no price API unless chosen", () => {
  expect(priceSource()).toBe("onchain");
  expect(fastPricesEnabled()).toBe(false);
  for (const hostname of [
    "sealpool.app",
    "sealabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst.onion",
    "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.dweb.link",
    "seal.eth.limo",
  ]) {
    vi.stubGlobal("location", { hostname });
    expect(priceSource()).toBe("onchain");
    expect(fastPricesEnabled()).toBe(false);
  }
  // An explicit choice wins on a mirror too.
  setPriceSource("binance");
  expect(priceSource()).toBe("binance");
});

it("keeps a past 'Binance off' choice private by moving it to on-chain prices", () => {
  storage.set(FAST_PRICES_KEY, "off");
  expect(priceSource()).toBe("onchain");
  setPriceSource("binance");
  expect(storage.get(PRICE_SOURCE_KEY)).toBe("binance");
  expect(storage.has(FAST_PRICES_KEY)).toBe(false);
});

it("counts only a revert as the chain refusing a price, not an RPC that timed out", () => {
  // Errors exactly as ethers makes them from a node's JSON-RPC reply to `eth_call`: every one is
  // a CALL_EXCEPTION ("missing revert data"), a timeout included.
  const provider = new JsonRpcProvider("http://127.0.0.1:9", 1, {
    staticNetwork: true,
  });
  const call = {
    method: "eth_call",
    params: [{ to: oracle, data: selector("getAssetPrice(address)") }],
    id: 1,
    jsonrpc: "2.0" as const,
  };
  const reply = (error: { code: number; message: string; data?: string }) =>
    provider.getRpcError(call, { id: 1, error });
  try {
    expect(refused(reply({ code: 3, message: "execution reverted" }))).toBe(
      true,
    );
    expect(
      refused(
        reply({ code: -32000, message: "execution reverted", data: "0x" }),
      ),
    ).toBe(true);
    expect(
      refused(
        reply({
          code: 3,
          message: "execution reverted: no source",
          data: "0x08c379a0" + "00".repeat(96),
        }),
      ),
    ).toBe(true);
    expect(refused(new Error("No Aave price."))).toBe(true);
    expect(refused(new Error("execution reverted"))).toBe(true);
    // A timeout, a rate limit or an overloaded node: the price is only late.
    const timeout = reply({ code: -32000, message: "upstream timeout" });
    expect(timeout).toMatchObject({ code: "CALL_EXCEPTION" });
    expect(refused(timeout)).toBe(false);
    expect(refused(reply({ code: 429, message: "Too Many Requests" }))).toBe(
      false,
    );
    expect(refused(new Error("request timeout"))).toBe(false);
  } finally {
    provider.destroy();
  }
});
