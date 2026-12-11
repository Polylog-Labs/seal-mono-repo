import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../src/files";
import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl, type PoolConfig } from "./fixtures/seal-pool";
import { unlockAccount } from "./fixtures/account-setup";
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
const usdc = mock.walletDeployment.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const HEAD = 24_000_000;
const TIP = 1_000_000_000;
/** The day's base fees, 8.1 gwei: with the 1 gwei tip, a median of 9.1 gwei. */
const DAY_FEE = 8_100_000_000;
const HIGH = "Gas is high: 36% above its 24-hour median (12 gwei vs 9.1 gwei).";

/**
 * Ethereum mainnet at `HEAD`: the day's base fees, the next block's `next`, and the recent tip.
 * With `refuse`, it refuses the day's history. Returns the blocks of history it served.
 */
async function ethereum(page: Page, next: number, refuse = false) {
  const served = { blocks: 0 };
  const hex = (value: number) => `0x${value.toString(16)}`;
  const answer = (call: { id: number; method: string; params: unknown[] }) => {
    const result = (value: unknown) => ({
      jsonrpc: "2.0",
      id: call.id,
      result: value,
    });
    if (call.method === "eth_chainId") return result("0x1");
    if (call.method === "eth_getBlockByNumber")
      return result({
        number: hex(HEAD),
        timestamp: hex(Math.floor(Date.now() / 1000)),
      });
    if (call.method === "eth_maxPriorityFeePerGas") return result(hex(TIP));
    if (call.method === "eth_feeHistory") {
      const [count, newest, percentiles] = call.params as [
        string,
        string,
        number[],
      ];
      const last = newest === "latest" ? HEAD : Number(newest);
      const blocks = Number(count);
      if (!percentiles.length) {
        if (refuse)
          return { jsonrpc: "2.0", id: call.id, error: { code: -32000 } };
        served.blocks += blocks;
      }
      const oldest = last - blocks + 1;
      return result({
        oldestBlock: hex(oldest),
        baseFeePerGas: Array.from({ length: blocks + 1 }, (_, i) =>
          hex(oldest + i > HEAD ? next : DAY_FEE),
        ),
        gasUsedRatio: Array(blocks).fill(0.5),
        ...(percentiles.length
          ? { reward: Array(blocks).fill([hex(TIP)]) }
          : {}),
      });
    }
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
  return served;
}

/** A relayer (the wire's info and transfer quote) that quotes transfers. */
async function relayer(page: Page) {
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  await page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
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
}

/** An account holding 25 USDC, on the Transfers page, with a review of a 10 USDC transfer open. */
async function reviewTransfer(page: Page) {
  await relayer(page);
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
  const unlock = page
    .getByRole("banner")
    .getByRole("button", { name: "Unlock", exact: true });
  await expect(unlock).toBeVisible({ timeout: 60_000 });
  await unlockAccount(page, FIXTURE_PASSWORD, unlock);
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
  await relayer(page);
  await installPool(page, deployment);
  await page.goto("/");
  await page
    .getByRole("banner")
    .getByRole("button", { name: "More", exact: true })
    .click();
  await page
    .getByRole("navigation", { name: "More pages" })
    .getByRole("button", { name: "Gas" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Gas station" }),
  ).toBeVisible();
}

const shots = process.env.SEAL_GAS_LEVEL_SHOTS;

test("a relayed review says when gas is more than 20% over its median", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // Next base fee 11.4 gwei: 12.4 gwei with the tip.
  const served = await ethereum(page, 11_400_000_000);
  const terms = await reviewTransfer(page);
  const note = terms.getByRole("note").filter({ hasText: "Gas is high" });
  await expect(note).toHaveText(HIGH);
  // The day, read once in chunks, is kept for the next read.
  expect(served.blocks).toBe(7200);
  const cached = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("seal:gas-median:v1:1") ?? "null"),
  );
  expect(cached?.fees).toHaveLength(7200);
  if (shots) await page.screenshot({ path: `${shots}/review-gas-high.png` });
});

test("nothing is said within 20% of the median", async ({ page }) => {
  test.setTimeout(180_000);
  // 10.92 gwei with the tip: exactly 120% of 9.1.
  const served = await ethereum(page, 9_920_000_000);
  const terms = await reviewTransfer(page);
  await expect.poll(() => served.blocks).toBe(7200);
  await expect(terms).toContainText("Relay fee");
  await expect(page.locator(".gas-level-notice")).toHaveCount(0);
});

test("the Gas page says so too", async ({ page }) => {
  await ethereum(page, 11_400_000_000);
  await gasPage(page);
  await expect(
    page.getByRole("note").filter({ hasText: "Gas is high" }),
  ).toHaveText(HIGH);
  if (shots) await page.screenshot({ path: `${shots}/gas-page-high.png` });
});

test("nothing is said when the RPC gives no history", async ({ page }) => {
  await ethereum(page, 11_400_000_000, true);
  await gasPage(page);
  // The page's own reading still shows the price.
  await expect(page.getByText("Base fee · next block")).toBeVisible();
  await expect(page.locator(".gas-level-notice")).toHaveCount(0);
});
