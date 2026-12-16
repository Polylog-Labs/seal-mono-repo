import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../src/files";
import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl, type PoolConfig } from "./fixtures/seal-pool";
import { unlockAccount } from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { fundedSealPool } from "./fixtures/funded-pool";
import { navigateMobile } from "./mobile-navigation";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };

/**
 * A review opens the moment Review is pressed, with what the form already knows: no page in
 * between. What it still waits for (here a slow relay fee quote) shows in its own rows, and the
 * confirm button says what it waits for until it is in. A quote that fails says so in the review,
 * which tries again in place.
 */
const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;
const usdc = mock.walletDeployment.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;

/** A relayer whose transfer quote waits until `release` (or fails while `failing`). */
function slowRelayer(page: Page) {
  const state = { failing: false, release: () => {} };
  let held = new Promise<void>((done) => (state.release = done));
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  const ready = page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
    if (path !== "/relay/quote") return route.fulfill({ status: 404 });
    await held;
    if (state.failing)
      return route.fulfill({ status: 503, json: { error: "Relayer busy" } });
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
  return {
    ready,
    state,
    /** Quotes from now on wait again. */
    hold: () => {
      held = new Promise<void>((done) => (state.release = done));
    },
  };
}

async function fundedAccount(page: Page) {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  const relayer = slowRelayer(page);
  await relayer.ready;
  await installPool(page, deployment);
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000");
    },
    { config: { ...deployment, rpcUrl }, position: usdc.id },
  );
  await fundedSealPool(page, deployment, BigInt(commitment));
  await page.reload();
  const unlock = page
    .getByRole("banner")
    .getByRole("button", { name: "Unlock", exact: true });
  await expect(unlock).toBeVisible({ timeout: 60_000 });
  await unlockAccount(page, FIXTURE_PASSWORD, unlock);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  if ((page.viewportSize()?.width ?? 1440) < 760)
    await navigateMobile(page, "Shielded transfers");
  else
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
      .first()
      .click();
  return relayer;
}

const card = (page: Page) => page.getByRole("tabpanel", { name: "Send" });
const terms = (page: Page) =>
  page.getByRole("complementary", { name: "Transaction review" });
const shotDir = process.env.SEAL_REVIEW_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!shotDir) return;
  // Past the panel's opening fade.
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shotDir}/${name}.png` });
};

test("a review opens at once and its confirm button waits for the fee quote", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const width = Number(process.env.SEAL_REVIEW_WIDTH ?? "1440");
  await page.setViewportSize({ width, height: width < 760 ? 844 : 1000 });
  const relayer = await fundedAccount(page);
  const to = paymentAddress({
    spendKeyHash: 123n,
    viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
  });
  await card(page).getByRole("button", { name: "Transfer asset" }).click();
  await page
    .getByRole("listbox", { name: "Transfer asset" })
    .getByRole("option", { name: /USDC/ })
    .click();
  await card(page).getByLabel("To", { exact: true }).fill(to);
  await card(page).getByLabel("Amount", { exact: true }).fill("10");
  await card(page)
    .getByRole("button", { name: /^Review transfer/ })
    .click();

  // The review is there before the quote: its title, amount and recipient, with no page between.
  const dialog = page.getByRole("dialog", {
    name: "Review reclaimable payment",
  });
  await expect(dialog).toBeVisible({ timeout: 5_000 });
  await shot(page, `pending-${width}`);
  await expect(page.getByText(/Preparing review/)).toHaveCount(0);
  await expect(dialog.locator(".review-amount strong")).toHaveText("10 USDC");
  await expect(dialog.locator(".seal-address-chip")).toHaveAttribute(
    "title",
    to,
  );
  // The fee rows wait in place, and the button says what it waits for.
  await expect(terms(page)).toContainText("Relay fee");
  await expect(terms(page).locator(".review-pending-value")).not.toHaveCount(0);
  const waiting = dialog.getByRole("button", {
    name: /^(Getting fee…|Syncing balances…)$/,
  });
  if (width < 760) {
    // A phone shows the terms on the review's second panel.
    const next = dialog.getByRole("button", { name: "Continue to review" });
    if (await next.isVisible()) await next.click();
  }
  await expect(waiting).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: /^Confirm transfer/ }),
  ).toHaveCount(0);

  // The quote is in: the rows fill and the button confirms, once the first payment to this
  // address is acknowledged, as ever.
  relayer.state.release();
  const confirm = dialog.getByRole("button", { name: /^Confirm transfer/ });
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  await expect(terms(page)).toContainText("0.05 USDC");
  await expect(terms(page).locator(".review-pending-value")).toHaveCount(0);
  await expect(waiting).toHaveCount(0);
  await shot(page, `ready-${width}`);
  const acknowledge = dialog.getByRole("checkbox", {
    name: "I checked the whole address with the recipient",
  });
  await expect(confirm).toBeDisabled();
  await acknowledge.check();
  await expect(confirm).toBeEnabled();

  // A quote that fails says so in the review, which tries again in place.
  await dialog
    .getByRole("button", {
      name: width <= 760 ? "Back" : "Close dialog",
      exact: true,
    })
    .click();
  relayer.hold();
  relayer.state.failing = true;
  // Back to the page's card, the send's only form.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await card(page)
    .getByRole("button", { name: /^Review transfer/ })
    .click();
  await expect(dialog).toBeVisible({ timeout: 5_000 });
  relayer.state.release();
  const failure = dialog.getByRole("alert");
  await expect(failure).toContainText("Relayer busy", { timeout: 30_000 });
  await shot(page, `failed-${width}`);
  relayer.hold();
  relayer.state.failing = false;
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(failure).toHaveCount(0);
  await expect(waiting).toBeVisible();
  relayer.state.release();
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  await expect(terms(page)).toContainText("0.05 USDC");
});
