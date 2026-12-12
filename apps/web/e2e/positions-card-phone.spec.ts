import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import { unlockAccount } from "./fixtures/account-setup";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

test("on a phone the Overview's positions card grows with its rows; nothing spills below it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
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
  const card = page.locator(".overview-assets > .assets-panel");
  // On a phone a row is one button (its asset's panel has the actions).
  await expect(card.getByTestId("asset-USDC")).toBeVisible();
  const fit = await card.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const rows = [...element.querySelectorAll("tbody tr")].map(
      (row) => row.getBoundingClientRect().bottom,
    );
    // A phone's list has no footer (its notes repeat the balance card's): the card ends with
    // its last row. A fixed height (440px on phones) once let three rows spill out.
    const list = element
      .querySelector(".asset-list-scroll")!
      .getBoundingClientRect();
    return {
      cardBottom: box.bottom,
      lowestRow: Math.max(...rows),
      gap: box.bottom - list.bottom,
      overflow: element.scrollHeight - element.clientHeight,
    };
  });
  expect(fit.lowestRow).toBeLessThanOrEqual(fit.cardBottom);
  expect(fit.overflow).toBeLessThanOrEqual(1);
  expect(fit.gap).toBeGreaterThanOrEqual(0);
  expect(fit.gap).toBeLessThanOrEqual(2);
});
