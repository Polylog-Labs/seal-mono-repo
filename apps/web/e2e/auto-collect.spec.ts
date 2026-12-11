import { expect, test, type Page, type Route } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };

/**
 * Received reclaimable payments collected on their own (auto-collect.ts), under a fake clock and
 * a mocked relayer, through the app's own collector, relay and status line
 * (fixtures/auto-collect.tsx): each payment gets a random 2 to 20 minute wait that a reload
 * keeps, is claimed by itself when it runs out, and lands in the balance; one worth less than 25
 * claim fees, or any with the setting off, is left to collect by hand.
 */
const RELAYER = "https://intent.sealpool.app";
const HASH = `0x${"ab".repeat(32)}`;
const FEE = 50_000n; // 0.05 USDC: 25 fees are 1.25 USDC.
const nf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const START = new Date("2026-12-10T12:00:00Z");

async function relayer(page: Page) {
  const state = { quotes: 0, submitted: [] as string[] };
  const common = {
    chainId: String(mock.chainId),
    pool: mock.sealPool!.pool,
    submissionKey: testXWingKey("49"),
  };
  await page.route(`${RELAYER}/**`, async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
    if (path === "/relay/quote") {
      state.quotes++;
      return route.fulfill({
        json: {
          ...transferQuote.body,
          ...common,
          feePosition: request.postDataJSON().feePosition,
          newRoot: Boolean(request.postDataJSON().newRoot),
          fee: FEE.toString(),
          // The page's clock is fake: its deadline follows it.
          deadline: String(
            Math.floor((await page.evaluate(() => Date.now())) / 1000) + 600,
          ),
        },
      });
    }
    if (path === "/relay/submit") {
      state.submitted.push(request.postData() ?? "");
      return route.fulfill({
        status: 202,
        json: {
          state: "broadcast",
          executionState: "broadcast",
          transactionHash: HASH,
        },
      });
    }
    if (path.startsWith("/relay/status/"))
      return route.fulfill({
        json: {
          state: "confirmed",
          executionState: "confirmed",
          transactionHash: HASH,
        },
      });
    return route.fulfill({ status: 404 });
  });
  return state;
}

const row = (page: Page, n: number) => page.locator(`li[data-nf="${nf(n)}"]`);
const minutes = async (page: Page, n: number) =>
  Number(/about (\d+) min/.exec(await row(page, n).innerText())?.[1]);
const pay = (page: Page, n: number, shares: bigint) =>
  page.evaluate(([id, s]) => window.__pay(id, s), [
    nf(n),
    shares.toString(),
  ] as const);

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: START });
});

test("a received payment waits 2 to 20 minutes, kept across a reload, then is collected on its own", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/auto-collect.html");
  await expect(page.getByTestId("balance")).toHaveText("0.00 USDC");
  // 100 USDC is worth 2,000 claim fees; 1.20 USDC is worth 24.
  await pay(page, 1, 100_000000n);
  await pay(page, 2, 1_200000n);
  await expect(row(page, 1)).toContainText(/Collecting in about \d+ min/);
  await expect(row(page, 2)).toContainText("Collect manually — small payment");
  const wait = await minutes(page, 1);
  expect(wait).toBeGreaterThanOrEqual(2);
  expect(wait).toBeLessThanOrEqual(20);

  // A reload keeps the wait: it is neither restarted nor redrawn.
  await page.reload();
  await expect(row(page, 1)).toContainText(`Collecting in about ${wait} min`);
  await page.clock.fastForward(60_000);
  expect(relay.submitted).toHaveLength(0);

  // Past the longest wait the payment is claimed by itself: one claim, one payment.
  await page.clock.fastForward("20:00");
  await expect(
    page.getByText(/Payment collected: 100\.00 USDC is in your balance\./),
  ).toBeVisible();
  await expect(page.getByTestId("balance")).toHaveText("99.95 USDC");
  await expect(row(page, 1)).toHaveCount(0);
  expect(relay.submitted).toHaveLength(1);

  // The small one stays for its owner, however long SEAL is open.
  await page.clock.fastForward("30:00");
  await expect(row(page, 2)).toContainText("Collect manually — small payment");
  expect(relay.submitted).toHaveLength(1);
});

test("exactly 25 claim fees is collected; one share less is not", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/auto-collect.html");
  await pay(page, 1, 25n * FEE);
  await pay(page, 2, 25n * FEE - 1n);
  await expect(row(page, 1)).toContainText(/Collecting in about \d+ min/);
  await expect(row(page, 2)).toContainText("Collect manually — small payment");
  await page.clock.fastForward("21:00");
  await expect(row(page, 1)).toHaveCount(0);
  await expect(page.getByTestId("balance")).toHaveText("1.20 USDC");
  expect(relay.submitted).toHaveLength(1);
});

test("a wait that ran out while SEAL was closed is drawn again, 1 to 5 minutes after it opens", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/auto-collect.html");
  await pay(page, 1, 100_000000n);
  await expect(row(page, 1)).toContainText(/Collecting in about \d+ min/);
  // Closed for an hour.
  await page.goto("about:blank");
  await page.clock.setSystemTime(new Date(START.getTime() + 3_600_000));
  await page.goto("/e2e/fixtures/auto-collect.html");
  await expect(row(page, 1)).toContainText(/Collecting in about [1-5] min/);
  await page.clock.fastForward(30_000);
  expect(relay.submitted).toHaveLength(0);
  await page.clock.fastForward("05:00");
  await expect(row(page, 1)).toHaveCount(0);
  expect(relay.submitted).toHaveLength(1);
});

test("with the setting off, nothing is collected on its own", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/auto-collect.html");
  const toggle = page.getByRole("switch", {
    name: "Collect received payments automatically",
  });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("link", { name: "Learn more" })).toHaveAttribute(
    "href",
    "https://docs.sealpool.app/send-receive/#receive-and-use-funds",
  );
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await pay(page, 1, 100_000000n);
  await expect(row(page, 1)).toContainText("Available");
  await expect(row(page, 1)).not.toContainText("Collecting");
  await page.clock.fastForward("30:00");
  await expect(row(page, 1)).toHaveCount(1);
  expect(relay.submitted).toHaveLength(0);
  expect(relay.quotes).toBe(0);
});
