import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import { openPage, unlockAccount } from "./fixtures/account-setup";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

test("the Overview's View all opens your own activity, even after Pool activity was chosen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!;
  await installPool(page, mock);
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000");
    },
    { config: { ...mock, rpcUrl }, position: usdc.id },
  );
  await fundedSealPool(page, mock, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toBeVisible();
  await openPage(page, "Activity");
  await page
    .getByRole("button", { name: "Pool activity", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Pool activity", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await openPage(page, "Overview");
  await page.getByRole("button", { name: /^View all/ }).click();
  await expect(
    page.getByRole("button", { name: "My activity", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
