import { expect, test, type Page } from "./fixtures/test";
import { AbiCoder, id, toBeHex, ZeroAddress } from "ethers";
import oracles from "../../../config/relay-oracles.ethereum.json" with { type: "json" };
import positionMocks, {
  forkDeployment,
} from "../test-support/fork-deployment.ts";
import {
  installPool,
  layerPoolRpc,
  rpcUrl,
  servePool,
} from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import {
  openPage,
  saveLockedAccount,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";

const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string) => id(signature).slice(0, 10);
const PRICE_RPC = "https://prices-rpc.example.test/";
const AAVE_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2";
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const feeds: Record<string, bigint> = {
  [oracles.nativeUsd.address]: 2350_00000000n, // ETH / USD
  [oracles.assets["0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599"].usd[0].address]:
    1_00000000n, // WBTC / BTC
  [oracles.assets["0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599"].usd[1].address]:
    79000_00000000n, // BTC / USD
  [oracles.assets["0xdAC17F958D2ee523a2206206994597C13D831ec7"].usd.address]:
    99_990000n, // USDT / USD
};

/** Chainlink feeds and Aave's oracle behind one intercepted Ethereum RPC. */
async function serveOracles(page: Page) {
  const calls: string[] = [];
  await page.route(PRICE_RPC, async (route) => {
    const body = route.request().postDataJSON();
    const reply = (q: { id: number; method: string; params: any[] }) => {
      calls.push(q.method);
      let result: string | undefined;
      if (q.method === "eth_chainId") result = "0x1";
      if (q.method === "eth_call") {
        const { to, data } = q.params[0];
        const feed = Object.keys(feeds).find(
          (address) => address.toLowerCase() === to.toLowerCase(),
        );
        if (feed && data.startsWith(selector("latestRoundData()"))) {
          const now = BigInt(Math.floor(Date.now() / 1000));
          result = coder.encode(
            ["uint80", "int256", "uint256", "uint256", "uint80"],
            [1n, feeds[feed], now, now, 1n],
          );
        } else if (data.startsWith(selector("ADDRESSES_PROVIDER()")))
          result = coder.encode(["address"], [AAVE_POOL]);
        else if (data.startsWith(selector("getPriceOracle()")))
          result = coder.encode(["address"], [AAVE_POOL]);
        else if (
          data.startsWith(selector("getAssetPrice(address)")) &&
          data.toLowerCase().endsWith(DAI.slice(2).toLowerCase())
        )
          result = coder.encode(["uint256"], [1_00100000n]);
      }
      return result === undefined
        ? {
            jsonrpc: "2.0",
            id: q.id,
            error: { code: 3, message: "execution reverted" },
          }
        : { jsonrpc: "2.0", id: q.id, result };
    };
    await route.fulfill({
      json: Array.isArray(body) ? body.map(reply) : reply(body),
    });
  });
  return calls;
}
const source = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Portfolio values", exact: true })
    .getByRole("button", { name, exact: true });

test("on-chain prices are the default and contact no price service; Binance is opt-in and arrives before the cached feed", async ({
  page,
}) => {
  await page.clock.install();
  let requests = 0;
  let feedRequests = 0;
  let release!: () => void;
  const slowFeed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/market?kind=prices", async (route) => {
    feedRequests++;
    await slowFeed;
    await route.fulfill({
      json: {
        quotes: {
          WETH: { usd: 2300, updatedAt: Date.now() - 30_000 },
          DAI: { usd: 1.002, updatedAt: Date.now() },
        },
      },
    });
  });
  await page.route("https://data-api.binance.vision/**", async (route) => {
    requests++;
    const request = route.request();
    expect(request.headers().referer).toBeUndefined();
    expect(request.headers().cookie).toBeUndefined();
    expect(new URL(request.url()).searchParams.get("symbols")).toBe(
      '["ETHUSDT","WBTCUSDT","USDCUSDT","XAUTUSDT"]',
    );
    // The page's clock runs ahead once fast-forwarded: quote in its time.
    const closeTime = await page.evaluate(() => Date.now());
    await route.fulfill({
      json: [
        { symbol: "ETHUSDT", lastPrice: "2400", closeTime, count: 10 },
        { symbol: "WBTCUSDT", lastPrice: "79800", closeTime, count: 10 },
      ],
    });
  });
  const rpc = await serveOracles(page);
  await page.goto("/e2e/fixtures/portfolio-prices.html");
  // On-chain only is the default: Chainlink feeds and Aave's oracle through the RPC.
  await expect(source(page, "On-chain only (your RPC)")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByLabel("Portfolio WETH", { exact: true })).toHaveText(
    "2350",
  );
  await expect(page.getByLabel("Asset list WBTC", { exact: true })).toHaveText(
    "79000",
  );
  await expect(page.getByLabel("Portfolio USDT", { exact: true })).toHaveText(
    "0.9999",
  );
  await expect(page.getByLabel("Portfolio DAI", { exact: true })).toHaveText(
    "1.001",
  );
  expect(rpc).toContain("eth_call");
  expect({ binance: requests, feed: feedRequests }).toEqual({
    binance: 0,
    feed: 0,
  });

  // Binance only once chosen.
  await source(page, "Fast (Binance)").click();
  await expect(page.getByLabel("Portfolio WETH", { exact: true })).toHaveText(
    "2400",
  );
  await expect(page.getByLabel("Asset list WBTC", { exact: true })).toHaveText(
    "79800",
  );
  await expect(page.getByLabel("Portfolio USDT", { exact: true })).toHaveText(
    "1",
  );
  expect(requests).toBe(1);
  release();
  await expect(page.getByLabel("Portfolio DAI", { exact: true })).toHaveText(
    "1.002",
  );

  // Back to on-chain: nothing more reaches a price service, across a reload too.
  await source(page, "On-chain only (your RPC)").click();
  await expect(page.getByLabel("Portfolio WETH", { exact: true })).toHaveText(
    "2350",
  );
  const before = { binance: requests, feed: feedRequests };
  await page.clock.fastForward(200_000);
  await page.reload();
  await expect(source(page, "On-chain only (your RPC)")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByLabel("Portfolio WETH", { exact: true })).toHaveText(
    "2350",
  );
  await page.clock.fastForward(200_000);
  expect({ binance: requests, feed: feedRequests }).toEqual(before);
});

test("choosing on-chain prices discards an in-flight Binance response", async ({
  page,
}) => {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: {
        quotes: {
          WETH: { usd: 2300, updatedAt: Date.now() },
        },
      },
    }),
  );
  await page.route("https://data-api.binance.vision/**", async (route) => {
    await delayed;
    await route
      .fulfill({
        json: [
          {
            symbol: "ETHUSDT",
            lastPrice: "9999",
            closeTime: Date.now(),
            count: 10,
          },
        ],
      })
      .catch(() => {});
  });
  await serveOracles(page);
  // Binance is opt-in: this person chose it earlier.
  await page.addInitScript(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  const requested = page.waitForRequest("https://data-api.binance.vision/**");
  await page.goto("/e2e/fixtures/portfolio-prices.html");
  const request = await requested;
  const aborted = page.waitForEvent(
    "requestfailed",
    (failed) => failed === request,
  );
  await source(page, "On-chain only (your RPC)").click();
  release();
  await aborted;
  await expect(page.getByLabel("Portfolio WETH", { exact: true })).toHaveText(
    "2350",
  );
  await expect(page.getByLabel("Asset list WETH", { exact: true })).toHaveText(
    "2350",
  );
});

/** The Overview's balance figure from here on, each time it changes: a passing state is caught. */
async function watchBalanceFigure(page: Page) {
  await page.evaluate(() => {
    const record = window as unknown as { figures: string[] };
    record.figures = [];
    const check = () => {
      const figure = document.querySelector(
        '.overview-top .balance-card [data-testid="private-balance"], .overview-top .balance-card [data-testid="private-balance-skeleton"]',
      );
      const text =
        figure?.getAttribute("data-testid") === "private-balance-skeleton"
          ? "skeleton"
          : (figure?.textContent ?? "none");
      if (record.figures.at(-1) !== text) record.figures.push(text);
    };
    check();
    new MutationObserver(check).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  return () =>
    page.evaluate(() => (window as unknown as { figures: string[] }).figures);
}

/** An account holding `shares` of the idle `position` on the mocked Sepolia pool (locked: unlock
 * it): its token's units, one for one. */
async function heldAccount(page: Page, position: string, shares: string) {
  await installPool(page, positionMocks);
  const commitment = await page.evaluate(
    async ({ config, position, shares }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, shares);
    },
    { config: { ...positionMocks, rpcUrl }, position, shares },
  );
  await fundedSealPool(page, positionMocks, BigInt(commitment));
}

/** The deployment's Aave oracle behind the account's RPC: WETH at `price()` (8 decimals), or a
 * failed read while it returns undefined. Every other call goes on to the pool fixtures. */
async function sepoliaOracle(page: Page, price: () => bigint | undefined) {
  const oracle = "0x00000000000000000000000000000000000000a0";
  const weth = positionMocks.tokens.find((t) => t.symbol === "WETH")!.address;
  layerPoolRpc(page, (q) => {
    const data: string = q.method === "eth_call" ? q.params[0].data : "";
    let result: string | undefined;
    if (
      data.startsWith(selector("ADDRESSES_PROVIDER()")) ||
      data.startsWith(selector("getPriceOracle()"))
    )
      result = coder.encode(["address"], [oracle]);
    else if (
      data.startsWith(selector("getAssetPrice(address)")) &&
      data.toLowerCase().endsWith(weth.slice(2).toLowerCase())
    ) {
      const usd = price();
      if (usd === undefined)
        return {
          jsonrpc: "2.0",
          id: q.id,
          error: { code: -32000, message: "upstream timeout" },
        };
      result = coder.encode(["uint256"], [usd]);
    }
    return result === undefined
      ? undefined
      : { jsonrpc: "2.0", id: q.id, result };
  });
}

test("Pool shows one ETH row and keeps the idle WETH balance separate from native ETH", async ({
  page,
}) => {
  const seal = positionMocks.sealPool;
  const wrapped = seal.positions.find(
    (p) => p.symbol === "WETH" && p.mode === "idle",
  )!;
  const native = { ...wrapped, symbol: "ETH", token: ZeroAddress };
  const config = forkDeployment({
    ...positionMocks,
    sealPool: {
      ...seal,
      positions: [
        { ...native, id: toBeHex(0n, 32), mode: "idle" },
        { ...native, id: toBeHex(1n << 160n, 32), mode: "aave" },
        ...seal.positions.filter(
          (p) => p.symbol !== "WETH" || p.mode === "idle",
        ),
      ],
    },
  });
  let weth = 0n;
  await servePool(page, config, undefined, (q) => {
    if (q.method !== "eth_call") return;
    const data: string = q.params[0].data;
    if (data.startsWith(selector("weth()")))
      return coder.encode(["address"], [wrapped.token]);
    if (data.startsWith(selector("getReserveData(address)")))
      return coder.encode(
        ["uint256[15]"],
        [[0n, 0n, 5n * 10n ** 25n, ...Array(12).fill(0n)]],
      );
    if (data.startsWith(selector("balanceOf(address)")))
      return coder.encode(["uint256"], [0n]);
    if (data.startsWith(selector("totalShares(uint256)"))) {
      const position = BigInt("0x" + data.slice(10));
      const amount =
        position === 0n
          ? 2n * 10n ** 18n
          : position === BigInt(wrapped.id)
            ? weth
            : 0n;
      return coder.encode(["uint256"], [amount]);
    }
  });
  await saveLockedAccount(page, config);
  await page.goto("/");
  await openPage(page, "Pool");
  const table = page.locator(".account-pool-table");
  const rows = table.locator(":scope > div");
  const eth = rows.filter({ has: page.getByText("ETH", { exact: true }) });
  await expect(eth).toContainText("2 ETH");
  await expect(eth).toContainText("5.13% APY");
  await expect(table).not.toContainText("WETH");
  await expect(rows).toHaveCount(config.tokens.length - 1);
  await expect(page.locator(".pool-balance-card")).toContainText(
    `${config.tokens.length - 1} assets`,
  );
  weth = 10n ** 18n;
  await page.reload();
  await openPage(page, "Pool");
  await expect(eth).toContainText("1 WETH");
  await expect(eth).toContainText("Idle");
  await expect(eth).toContainText("2 ETH");
  await expect(eth).toHaveCount(1);
  await expect(rows).toHaveCount(config.tokens.length - 1);
  await expect(table.getByText("wstETH", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(eth).toBeVisible();
  expect(await table.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

test("Pool estimates yield from its recent total while the vaults sync, then reconciles", async ({
  page,
}) => {
  await servePool(page, positionMocks);
  await saveLockedAccount(page, positionMocks);
  await page.clock.install();
  const pool = await fundedSealPool(page, positionMocks, []);
  const usdc = positionMocks.tokens.find((t) => t.symbol === "USDC")!;
  // Only the Aave USDC vault holds assets. The reserve pays 5% APR.
  layerPoolRpc(page, (q) => {
    if (q.method !== "eth_call") return;
    const data: string = q.params[0].data;
    const answer = (result: string) => ({ jsonrpc: "2.0", id: q.id, result });
    if (
      data.startsWith(selector("totalShares(uint256)")) &&
      BigInt("0x" + data.slice(10)) >> 160n === 0n
    )
      return answer(coder.encode(["uint256"], [0n]));
    if (
      data.startsWith(selector("aTokenOf(address)")) &&
      !data.toLowerCase().endsWith(usdc.address.slice(2).toLowerCase())
    )
      return answer(coder.encode(["uint256"], [0n]));
    if (data.startsWith(selector("getReserveData(address)")))
      return answer(
        coder.encode(
          ["uint256[15]"],
          [[0n, 0n, 5n * 10n ** 25n, ...Array(12).fill(0n)]],
        ),
      );
  });
  pool.earn(95000_000001n);
  await page.goto("/");
  await openPage(page, "Pool");
  const card = page.locator(".pool-balance-card");
  const badge = card.getByTestId("balance-sync");
  const total = card.getByTestId("pool-balance");
  const amount = async () =>
    Number((await total.textContent())!.replace(/[$,]/g, ""));
  await expect(total).toHaveText(/^\$95,000\.00/);
  await expect(card).toContainText("5.13%");
  await expect(badge).toHaveCount(0);
  pool.hold();
  await page.reload();
  await openPage(page, "Pool");
  await expect(card).toContainText("Saved balance");
  await expect(badge).toHaveText("Syncing");
  await expect(badge.locator("svg")).toBeVisible();
  const initial = await amount();
  await page.clock.fastForward(2_000);
  // Two seconds at the weighted rate, well above a decorative tick.
  expect((await amount()) - initial).toBeCloseTo(
    (95000 * 0.05 * 2) / (365 * 86400),
    4,
  );
  // A blocked read must not let the display estimate yield indefinitely.
  await page.clock.fastForward(5 * 60_000);
  await page.clock.fastForward(1_000);
  await expect(total).toHaveText("$95,000.00000000");
  await expect(badge).toHaveText("Syncing");
  pool.release();
  await expect(card).toContainText("Live vault balances");
  await expect(badge).toHaveCount(0);
  await page.clock.fastForward(1_000);
  const live = await amount();
  await page.clock.fastForward(2_000);
  expect(await amount()).toBeGreaterThan(live);
});

test("Pool keeps its last complete total across missing prices, a reload and a failed vault read", async ({
  page,
}) => {
  await page.setViewportSize({ width: 440, height: 956 });
  await servePool(page, positionMocks);
  await saveLockedAccount(page, positionMocks);
  await page.clock.install();
  // Keep the chain head current when the browser's clock advances past a price's lifetime.
  await fundedSealPool(page, positionMocks, []);
  // The account stays locked. This pool holds 1 WETH and 500 USDC in its idle vaults.
  const idle = (symbol: string) =>
    BigInt(
      positionMocks.walletDeployment.positions.find(
        (p) => p.symbol === symbol && p.mode === "idle",
      )!.id,
    );
  const weth = idle("WETH"),
    usdc = idle("USDC");
  let price: bigint | undefined;
  let reads = 0;
  await sepoliaOracle(page, () => {
    reads++;
    return price;
  });
  let failVault = false;
  let empty = false;
  layerPoolRpc(page, (q) => {
    if (q.method !== "eth_call") return;
    const data: string = q.params[0].data;
    const answer = (result: string) => ({ jsonrpc: "2.0", id: q.id, result });
    if (data.startsWith(selector("balanceOf(address)")))
      return answer(coder.encode(["uint256"], [0n]));
    if (!data.startsWith(selector("totalShares(uint256)"))) return;
    const id = BigInt("0x" + data.slice(10));
    if (id === weth && failVault)
      return {
        jsonrpc: "2.0",
        id: q.id,
        error: { code: -32000, message: "upstream timeout" },
      };
    const amount = empty
      ? 0n
      : id === weth
        ? 10n ** 18n
        : id === usdc
          ? 500_000000n
          : 0n;
    return answer(coder.encode(["uint256"], [amount]));
  });
  await page.goto("/");
  await openPage(page, "Pool");
  const total = page.getByTestId("pool-balance");
  const status = page.locator(".pool-balance-card .earning-status");
  const badge = page.getByTestId("balance-sync");
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(page.locator(".pool-assets")).toContainText("$500.00");
  await expect(page.getByTestId("pool-balance-skeleton")).toBeVisible();
  await expect(badge).toHaveText("Syncing");
  const card = page.locator(".pool-balance-card");
  await page.evaluate(() => document.fonts.ready);
  const loading = await card.boundingBox();
  price = 2000_00000000n;
  await page.clock.fastForward(6_000);
  await expect(total).toHaveText(/^\$2,500\.00/);
  await expect(status).toContainText("Live vault balances");
  await expect(badge).toHaveCount(0);
  expect(await card.boundingBox()).toEqual(loading);

  // The price is too old, then the page reloads with the oracle still unavailable.
  price = undefined;
  await page.clock.fastForward(6 * 60_000);
  await expect(status).toContainText("Saved balance");
  await expect(badge).toHaveText("Syncing");
  await expect(total).toHaveText(/^\$2,500\.00/);
  expect(await card.boundingBox()).toEqual(loading);
  await page.reload();
  await openPage(page, "Pool");
  await expect(status).toContainText("Saved balance");
  await expect(total).toHaveText(/^\$2,500\.00/);
  await expect(page.locator(".pool-assets")).toContainText("$500.00");
  price = 2100_00000000n;
  await page.clock.fastForward(6_000);
  await expect(total).toHaveText(/^\$2,600\.00/);
  await expect(status).toContainText("Live vault balances");

  // The new USDC balance alone cannot replace a complete read. Both vaults
  // really being empty on the next retry must replace it, including with zero.
  failVault = empty = true;
  await page.clock.fastForward(61_000);
  await expect(status).toContainText("Saved balance");
  await expect(badge).toHaveText("Syncing");
  await page.clock.fastForward(1_000);
  await expect(total).toHaveText("$2,600.00000000");
  failVault = false;
  await page.clock.fastForward(6_000);
  await expect(total).toHaveText(/^\$0\.00/);
  await expect(status).toContainText("Live vault balances");
  await expect(badge).toHaveCount(0);
});

test("an aged on-chain price keeps the Overview's dollar total, as a syncing estimate, until a fresh one arrives", async ({
  page,
}) => {
  await page.clock.install();
  await page.route("**/api/market?kind=prices", (route) => route.abort());
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  const weth = positionMocks.walletDeployment.positions.find(
    (p) => p.symbol === "WETH" && p.mode === "idle",
  )!;
  // One WETH.
  await heldAccount(page, weth.id, "1000000000000000000");
  let price: bigint | undefined = 2000_00000000n;
  await sepoliaOracle(page, () => price);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const balance = page.getByTestId("private-balance");
  const badge = page.getByTestId("balance-sync");
  const card = page.locator(".overview-top .balance-card");
  const status = card.locator(".earning-status");
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveCount(0);
  await expect(status).toContainText("Sepolia · Private balance");
  const figures = await watchBalanceFigure(page);

  // The oracle stops answering for WETH. A minute on, its last price is still current.
  price = undefined;
  await page.clock.fastForward(61_000);
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(badge).toHaveCount(0);
  // Past five minutes it has aged: the total stays, as an estimate that says it is refreshing.
  await page.clock.fastForward(5 * 60_000);
  await expect(badge).toHaveText("Syncing");
  await expect(balance).toHaveText(/^\$2,000\.00/);
  await expect(status).toContainText("estimated balance");
  await expect(card.locator(".balance-card-bottom")).not.toContainText("—");
  await page.clock.fastForward(30_000);
  await expect(badge).toHaveText("Syncing");
  await expect(balance).toHaveText(/^\$2,000\.00/);

  // The oracle answers again: the refresh it keeps retrying brings the new price, and the badge goes.
  price = 2100_00000000n;
  await page.clock.fastForward(61_000);
  await expect(balance).toHaveText(/^\$2,100\.00/);
  await expect(badge).toHaveCount(0);
  await expect(status).toContainText("Sepolia · Private balance");
  expect((await figures()).filter((text) => !text.startsWith("$"))).toEqual([]);
});

test("a price feed that fails after the first load keeps the Overview's dollar total from saved quotes", async ({
  page,
}) => {
  await page.clock.install();
  // Fast prices were chosen on this device: SEAL's cached feed, with Binance unreachable.
  await page.addInitScript(() =>
    localStorage.setItem("seal:price-source:v1", "binance"),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  let feedUp = true;
  let feedRequests = 0;
  await page.route("**/api/market?kind=prices", async (route) => {
    feedRequests++;
    if (!feedUp) return route.fulfill({ status: 503, json: { error: "down" } });
    // In the page's time: its clock runs ahead once fast-forwarded.
    const now = await page.evaluate(() => Date.now());
    await route.fulfill({
      json: {
        quotes: {
          USDC: { usd: feedRequests > 1 ? 0.999 : 1, updatedAt: now },
        },
      },
    });
  });
  const usdc = positionMocks.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!;
  // 1,000 USDC.
  await heldAccount(page, usdc.id, "1000000000");
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const balance = page.getByTestId("private-balance");
  const badge = page.getByTestId("balance-sync");
  await expect(balance).toHaveText(/^\$1,000\.00/);
  await expect(badge).toHaveCount(0);
  const figures = await watchBalanceFigure(page);

  // The feed fails from now on, and its quote ages past five minutes.
  feedUp = false;
  await page.clock.fastForward(6 * 60_000);
  await expect(badge).toHaveText("Syncing");
  await expect(balance).toHaveText(/^\$1,000\.00/);
  // An aged quote is asked for again, on a bounded backoff.
  const before = feedRequests;
  await page.clock.fastForward(61_000);
  await expect.poll(() => feedRequests).toBeGreaterThan(before);
  await expect(balance).toHaveText(/^\$1,000\.00/);

  feedUp = true;
  await page.clock.fastForward(61_000);
  await expect(balance).toHaveText(/^\$999\.00/);
  await expect(badge).toHaveCount(0);
  expect((await figures()).filter((text) => !text.startsWith("$"))).toEqual([]);
});
