import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import { openPage, unlockAccount } from "./fixtures/account-setup";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

const openTransfers = (page: import("@playwright/test").Page) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .click();

test("the Send card's asset picker names what each asset can send", async ({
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
  await expect(page.getByTestId("private-balance")).toContainText("$25.00");

  await openTransfers(page);
  await page.getByRole("button", { name: "Transfer asset" }).click();
  const option = page.getByRole("option", { name: /USDC/ });
  await expect(option).toContainText("Available");
  await expect(option).toContainText("25 USDC");
  await page.keyboard.press("Escape");

  // Hidden balances stay hidden in the picker too.
  await openPage(page, "Overview");
  await page.getByRole("button", { name: "Hide balance" }).click();
  await openTransfers(page);
  await page.getByRole("button", { name: "Transfer asset" }).click();
  await expect(page.getByRole("option", { name: /USDC/ })).toContainText(
    "••••",
  );
  await expect(page.getByRole("option", { name: /USDC/ })).not.toContainText(
    "25 USDC",
  );
});
