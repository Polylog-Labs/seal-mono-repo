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

/**
 * The relayer can't be reached, on a phone with no wallet connected: a send says the relayer is
 * down and offers both ways on (a wallet that pays the gas, or waiting for the relayer), instead
 * of only asking for a wallet. Try again checks the relayer at once.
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
const DOWN =
  "The relayer couldn’t be reached. You can connect a wallet to submit this transaction yourself and pay the network fee in ETH, or wait until the relayer is back online.";

const shotDir = process.env.SEAL_RELAYER_DOWN_SHOTS;
/** With SEAL_RELAYER_DOWN_SHOTS=<dir>: the phone's screen at each step. */
const shot = async (page: Page, name: string) => {
  if (shotDir) await page.screenshot({ path: `${shotDir}/${name}.png` });
};

/** The relayer: unreachable (every request fails at the network) until `up` is set. */
async function relayer(page: Page) {
  const state = { up: false };
  await page.route(`${RELAYER}/**`, (route) => {
    if (!state.up) return route.abort("connectionrefused");
    const path = new URL(route.request().url()).pathname;
    if (path !== "/relay/info") return route.fulfill({ status: 404 });
    return route.fulfill({
      json: {
        ...relayInfo.body,
        chainId: String(mock.chainId),
        pool: mock.pool,
        submissionKey: KEY,
      },
    });
  });
  return state;
}

/** An account holding 25 USDC, unlocked on the Transfers page, with no wallet connected. */
async function fundedAccount(page: Page) {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  const state = await relayer(page);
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
  await navigateMobile(page, "Shielded transfers");
  return state;
}

test("a phone says the relayer is down, and offers a wallet or waiting", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const relayerState = await fundedAccount(page);
  const card = page.getByRole("tabpanel", { name: "Send" });
  await card.getByLabel("To", { exact: true }).fill(
    paymentAddress({
      spendKeyHash: 123n,
      viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
    }),
  );
  await card.getByLabel("Amount", { exact: true }).fill("1");
  await card.getByRole("button", { name: /^Review transfer/ }).click();

  // Before any review to confirm: the relayer is down, and both ways on.
  const notice = page.getByRole("dialog").locator(".relayer-down-notice");
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(notice).toContainText("The relayer is temporarily down");
  await expect(notice).toContainText(DOWN);
  await expect(
    notice.getByRole("button", { name: "Connect wallet", exact: true }),
  ).toBeVisible();
  await expect(
    notice.getByRole("button", { name: "Try again", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Connect a funding wallet.")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Confirm transfer/ }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await shot(page, "request-status");

  // Try again checks the relayer and goes back to the send card: still down, so the notice stays,
  // over the card's own Connect wallet.
  await notice.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const details = card;
  await expect(details.locator(".relayer-down-notice")).toContainText(DOWN);
  await expect(
    details.getByRole("button", { name: /^Connect wallet/ }).last(),
  ).toBeVisible();
  await shot(page, "send-details");

  // The relayer is back: Try again finds it, and the notice goes.
  relayerState.up = true;
  await details
    .locator(".relayer-down-notice")
    .getByRole("button", { name: "Try again", exact: true })
    .click();
  await expect(details.locator(".relayer-down-notice")).toHaveCount(0);
  await expect(
    details.getByRole("button", { name: /^Review transfer/ }),
  ).toBeVisible();
});
