import { AbiCoder } from "ethers";
import ethereumOracles from "../../../config/relay-oracles.ethereum.json" with { type: "json" };
import { xwingPublicKey } from "@seal-pool/sdk";
import gasReport from "../../../config/measured-gas.json" with { type: "json" };
import { paymentAddress } from "../src/files";
import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import {
  deferredResponse,
  installPool,
  rpcUrl,
  servePool,
  type PoolConfig,
} from "./fixtures/seal-pool";
import { openPage, unlockAccount } from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { fundedSealPool } from "./fixtures/funded-pool";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };

const RELAYER = "https://intent.sealpool.app";
/** The Ethereum RPC a test-network app reads mainnet's gas from (`gasStationRpcs`). */
const MAINNET = "https://ethereum-rpc.publicnode.com";
const KEY = testXWingKey("49");
/** The mock pool with a production-style relayer: a pinned key, no discovery. */
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;
const usdc = mock.walletDeployment!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const GWEI = 1_000_000_000n;
/** The relayer's 30-day median of hourly median base fees: 9.1 gwei. */
const MEDIAN = 9_100_000_000n;
const HIGH =
  /Ethereum gas is high\s*12\.4 gwei\s*1\.36× the 30-day median of 9\.1 gwei/;

/** Ethereum fee history and optional Chainlink ETH price, independent of the relayer. */
async function ethereum(page: Page, ethUsd?: number) {
  const hex = (value: bigint | number) => `0x${value.toString(16)}`;
  const answer = (call: { id: number; method: string; params: unknown[] }) => {
    const result = (value: unknown) => ({
      jsonrpc: "2.0",
      id: call.id,
      result: value,
    });
    if (call.method === "eth_chainId") return result("0x1");
    const feed = ethereumOracles.nativeUsd;
    if (
      ethUsd &&
      call.method === "eth_call" &&
      (call.params[0] as { to: string }).to === feed.address.toLowerCase()
    ) {
      const now = Math.floor(Date.now() / 1000);
      return result(
        AbiCoder.defaultAbiCoder().encode(
          ["uint80", "int256", "uint256", "uint256", "uint80"],
          [1, BigInt(ethUsd) * 10n ** BigInt(feed.decimals), now, now, 1],
        ),
      );
    }
    if (call.method === "eth_getBlockByNumber")
      return result({
        number: hex(24_000_000),
        timestamp: hex(Math.floor(Date.now() / 1000)),
        baseFeePerGas: hex(8n * GWEI),
      });
    if (call.method === "eth_maxPriorityFeePerGas") return result(hex(GWEI));
    if (call.method === "eth_feeHistory")
      return result({
        oldestBlock: hex(24_000_000),
        baseFeePerGas: [hex(8n * GWEI), hex(8n * GWEI)],
        gasUsedRatio: [0.5],
        reward: [[hex(GWEI)]],
      });
    return {
      jsonrpc: "2.0",
      id: call.id,
      error: { code: -32601, message: "not here" },
    };
  };
  await page.route(`${MAINNET}/**`, (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: Array.isArray(body) ? body.map(answer) : answer(body),
    });
  });
  await page.route("https://mainnet.base.org/**", (route) => route.abort());
}

/**
 * A relayer (the wire's info and transfer quote) that quotes transfers and reports its gas at
 * `GET /relay/batch`: the next base fee `base` against its 30-day median, or, with `median`
 * null, no median yet. With `off`, its batch route is off, which reports no gas; with `down`,
 * the read fails. Returns how often it was read.
 */
async function relayer(
  page: Page,
  {
    base = 9n * GWEI,
    median = MEDIAN as bigint | null,
    down = false,
    off = false,
  }: {
    base?: bigint;
    median?: bigint | null;
    down?: boolean;
    off?: boolean;
  } = {},
) {
  const reads = { batch: 0, base, median };
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  await page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
    if (path === "/relay/batch") {
      reads.batch++;
      const { base, median } = reads;
      if (down) return route.fulfill({ status: 503, json: {} });
      if (off)
        return route.fulfill({ json: { enabled: false, reason: "off" } });
      const now = Math.floor(Date.now() / 1000);
      return route.fulfill({
        json: {
          enabled: true,
          operations: ["transfer", "withdraw"],
          slots: 16,
          tiers: [4, 8, 16],
          defaultTier: 8,
          windows: [3600, 14400, 43200],
          marginBps: 1000,
          block: 100,
          updatedAt: now,
          queue: {
            queued: 0,
            oldestWaitSeconds: null,
            coverageBps: 0,
            triggerGasPriceWei: null,
            toFill: { "4": 4, "8": 8, "16": 16 },
            nextDeadline: null,
          },
          inFlight: null,
          gas: {
            priceWei: String(base + base / 8n + GWEI),
            baseFeeWei: String(base),
            median30dWei: median === null ? null : String(median),
            hours: median === null ? 0 : 720,
            since: median === null ? null : now - 2592000,
            source: "ethereum-mainnet",
          },
          forecast: [],
          history: {
            admitted24h: 0,
            settled24h: 0,
            batches24h: 0,
            medianWaitSeconds: null,
            lastSettledAt: null,
            aggregationSeconds: null,
          },
        },
      });
    }
    if (path !== "/relay/quote") return route.fulfill({ status: 404 });
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: {
        ...transferQuote.body,
        ...common,
        feePosition: body.feePosition,
        newRoot: Boolean(body.newRoot),
        fee: "50000",
        deadline: String(Math.floor(Date.now() / 1000) + 120),
      },
    });
  });
  return reads;
}

/** An account holding 25 USDC, on the Transfers page, with a review of a 10 USDC transfer open. */
async function reviewTransfer(page: Page) {
  await ethereum(page);
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, deployment);
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000");
    },
    { config: { ...deployment, rpcUrl }, position: usdc.id },
  );
  await fundedSealPool(page, deployment, BigInt(commitment), undefined, {
    committed: true,
  });
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .first()
    .click();
  const card = page.getByRole("tabpanel", { name: "Send" });
  const to = paymentAddress({
    spendKeyHash: 123n,
    viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
  });
  const field = card.getByLabel("To", { exact: true });
  const change = card.getByRole("button", { name: "Change recipient" });
  await expect(field.or(change).first()).toBeVisible();
  if (await change.isVisible()) await change.click();
  await field.fill(to);
  await card.getByLabel("Amount", { exact: true }).fill("10");
  await card.getByRole("button", { name: /^Review transfer/ }).click();
  const terms = page.getByRole("complementary", { name: "Transaction review" });
  await expect(terms).toContainText("Relay fee", { timeout: 30_000 });
  return terms;
}

async function gasPage(page: Page) {
  await ethereum(page);
  await servePool(page, deployment);
  await page.goto("/?page=status");
  await openPage(page, "Gas");
  await expect(
    page.getByRole("heading", { name: "Gas station" }),
  ).toBeVisible();
}

const shots = process.env.SEAL_GAS_LEVEL_SHOTS;

test("Base costs stay in place through a missed reading and fill on refresh", async ({
  page,
}) => {
  await ethereum(page, 2500);
  await relayer(page);
  const pending = deferredResponse();
  await page.route("https://mainnet.base.org/**", async (route) => {
    await pending.promise;
    await route.abort();
  });
  await servePool(page, deployment);
  await page.goto("/?page=gas");
  const gas = page.locator(".gas-station");
  const card = gas.locator(".status-card").filter({
    has: page.getByRole("heading", { name: "Base", exact: true }),
  });
  const refresh = gas.locator(".status-refresh");
  await expect(gas).toContainText("Ethereum as of block 24,000,000");
  await expect(card.locator("dd .balance-skeleton")).toHaveCount(3);
  await expect(gas.locator(".gas-table-head .balance-skeleton")).toBeVisible();
  const costs = gas.locator('td[data-label="Base"]');
  await expect(costs.locator("strong .balance-skeleton")).toHaveCount(
    await costs.count(),
  );
  await expect(gas.locator(".gas-fee .balance-skeleton").first()).toBeVisible();
  pending.release();
  await expect(refresh).toBeEnabled();
  await expect(card).not.toContainText(/unavailable/i);
  await expect(costs.first().locator("strong .balance-skeleton")).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/gas-base-loading.png` });

  await page.route("https://mainnet.base.org/**", (route) => {
    const calls: { id: number; method: string }[] = route
      .request()
      .postDataJSON();
    const results: Record<string, unknown> = {
      eth_chainId: "0x2105",
      eth_getBlockByNumber: {
        number: "0x100",
        timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16),
      },
      eth_gasPrice: "0x5b8d80",
      eth_call: AbiCoder.defaultAbiCoder().encode(["uint256"], [0]),
    };
    return route.fulfill({
      json: calls.map(({ id, method }) => ({
        id,
        jsonrpc: "2.0",
        result: results[method],
      })),
    });
  });
  await refresh.click();
  await expect(card).toContainText("0.006 gwei");
  await expect(gas).toContainText("Base as of block 256");
  await expect(costs.first()).toContainText("ETH");
  await expect(gas.locator(".balance-skeleton")).toHaveCount(0);
});

test("sandbox gas prices a measured send from the network tip and ETH price", async ({
  page,
}) => {
  await ethereum(page, 2500);
  await page.goto("/sandbox?network=ethereum#gas");
  const gas = page.locator(".gas-station");
  await expect(gas).toContainText("Block 24,000,000");
  await expect(gas).toContainText("9 gwei");
  await expect(gas).toContainText("$2,500.00");
  const send = gas.getByRole("row").filter({ hasText: "Send (reclaimable)" });
  const units = gasReport.measurements.find(
    (row) => row.id === "transfer-2-relayed",
  )!.gas;
  const cents = Math.ceil((units * 9 * 2500 * 100) / 1e9);
  await expect(send.locator('td[data-label="Ethereum"]')).toContainText(
    `$${(cents / 100).toFixed(2)}`,
  );
  const fee = send.locator(".gas-fee strong");
  const usdc = Number.parseFloat(await fee.innerText());
  // Each relayed send pays for its own gas and one share of claiming
  // the relayer's fee note, with the allowance applied to both receipts.
  const claim = gasReport.measurements.find(
    (row) => row.id === "consolidate-8",
  )!.gas;
  const relayedUnits =
    Math.ceil((units * 115) / 100) +
    Math.ceil((claim * 115) / 100) / gasReport.claimBatch;
  const expectedCents = Math.ceil((relayedUnits * 9 * 2500 * 110) / 1e9);
  expect(usdc).toBe(expectedCents / 100);
  await expect(gas).toContainText("15% gas allowance");
  await expect(gas).toContainText("10% markup");
  await gas.getByRole("radio", { name: "WETH" }).click();
  await expect(fee).toContainText("WETH");
  // The table rounds token costs up to three significant figures below one.
  expect(Number.parseFloat(await fee.innerText())).toBeCloseTo(usdc / 2500, 3);
});

test("a missed gas poll labels the saved block and reverts to demo fees when it expires", async ({
  page,
}) => {
  await page.clock.install();
  await ethereum(page, 2500);
  await page.goto("/sandbox?network=ethereum#gas");
  const card = page.locator(".gas-station .status-card").filter({
    has: page.getByRole("heading", { name: "Ethereum", exact: true }),
  });
  await expect(card).toContainText("Block 24,000,000");
  await page.route(`${MAINNET}/**`, (route) => route.abort());
  await page.clock.fastForward(121_000);
  await expect(card).toContainText("Saved block 24,000,000");
  await expect(card).toContainText("$2,500.00");
  await page.clock.fastForward(180_000);
  await expect(card).toContainText("Demo");
  await expect(card).toContainText("0.14 gwei");
  await expect(card).not.toContainText("$2,500.00");
});

test("a relayed review says when gas is more than 20% over the relayer's 30-day median", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // Next base fee 12.4 gwei against a 9.1 gwei median.
  const reads = await relayer(page, { base: 12_400_000_000n });
  const terms = await reviewTransfer(page);
  const note = terms
    .getByRole("note")
    .filter({ hasText: "Ethereum gas is high" });
  await expect(note).toHaveText(HIGH);
  expect(reads.batch).toBeGreaterThan(0);
  // The browser keeps no fee history of its own.
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith("seal:gas")),
    ),
  ).toEqual([]);
  if (shots) await page.screenshot({ path: `${shots}/review-gas-high.png` });
});

test("nothing is said within 20% of the median", async ({ page }) => {
  test.setTimeout(180_000);
  // 10.92 gwei: exactly 120% of 9.1.
  const reads = await relayer(page, { base: 10_920_000_000n });
  const terms = await reviewTransfer(page);
  await expect.poll(() => reads.batch).toBeGreaterThan(0);
  await expect(terms).toContainText("Relay fee");
  await expect(page.locator(".gas-level-notice")).toHaveCount(0);
});

test("the Gas page shows the more expensive of both ETH conversion receipts", async ({
  page,
}) => {
  await relayer(page, { base: 10n * GWEI });
  await gasPage(page);
  const receipts = gasReport.measurements.filter(
    (row) => row.operation === "convert",
  );
  expect(receipts).toHaveLength(2);
  const gas = Math.max(...receipts.map((row) => row.gas));
  const row = page.getByRole("row").filter({ hasText: "Switch idle ↔ Aave" });
  await expect(row).toBeVisible();
  await expect(row.locator('td[data-label="Gas"]')).toHaveText(
    gas.toLocaleString("en-US"),
  );
});

test("an open gas page follows new base fees and the rolling median without a reload", async ({
  page,
}) => {
  await page.clock.install();
  const readings = await relayer(page, {
    base: 778_134_762n,
    median: 124_501_562n,
  });
  await gasPage(page);
  const notice = page.locator(".gas-level-notice");
  await expect(notice).toContainText("6.25× the 30-day median of 0.1245 gwei");
  readings.base = 500_000_000n;
  readings.median = 125_000_000n;
  await page.clock.fastForward(12_100);
  await expect(notice).toContainText("4× the 30-day median of 0.125 gwei");
  readings.base = 150_000_000n;
  await page.clock.fastForward(12_100);
  await expect(notice).toHaveCount(0);
});

test("the Gas page says so too", async ({ page }) => {
  await relayer(page, { base: 12_400_000_000n });
  await gasPage(page);
  await expect(
    page.getByRole("note").filter({ hasText: "Ethereum gas is high" }),
  ).toHaveText(HIGH);
  if (shots) await page.screenshot({ path: `${shots}/gas-page-high.png` });
});

test("nothing is said when the relayer has no median yet", async ({ page }) => {
  const reads = await relayer(page, { base: 50n * GWEI, median: null });
  await gasPage(page);
  // The page's own reading still shows the price.
  await expect(page.getByText("Base fee · next block")).toBeVisible();
  await expect.poll(() => reads.batch).toBeGreaterThan(0);
  await expect(page.locator(".gas-level-notice")).toHaveCount(0);
});

test("nothing is said when the relayer's batch route is off", async ({
  page,
}) => {
  const reads = await relayer(page, { base: 50n * GWEI, off: true });
  await gasPage(page);
  await expect(page.getByText("Base fee · next block")).toBeVisible();
  await expect.poll(() => reads.batch).toBeGreaterThan(0);
  await expect(page.locator(".gas-level-notice")).toHaveCount(0);
});

test("nothing is said when the relayer doesn't answer", async ({ page }) => {
  const reads = await relayer(page, { down: true });
  await gasPage(page);
  await expect(page.getByText("Base fee · next block")).toBeVisible();
  await expect.poll(() => reads.batch).toBeGreaterThan(0);
  await expect(page.locator(".gas-level-notice")).toHaveCount(0);
});
