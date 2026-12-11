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
  await expect(
    card.getByRole("button", { name: /^Withdraw/ }).first(),
  ).toBeVisible();
  const fit = await card.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const buttons = [...element.querySelectorAll("button")]
      .filter((button) => /^(Deposit|Withdraw)/.test(button.textContent ?? ""))
      .map((button) => button.getBoundingClientRect().bottom);
    const footer = element
      .querySelector(".asset-footer")!
      .getBoundingClientRect();
    return {
      cardBottom: box.bottom,
      lowestButton: Math.max(...buttons),
      footerBottom: footer.bottom,
      // Sized to its content, the footer follows the list directly. A fixed height (440px on
      // phones) left a gap above the footer with one row and let three rows spill out.
      gap:
        footer.top -
        element.querySelector(".asset-list-scroll")!.getBoundingClientRect()
          .bottom,
      overflow: element.scrollHeight - element.clientHeight,
    };
  });
  expect(fit.lowestButton).toBeLessThanOrEqual(fit.cardBottom);
  expect(fit.footerBottom).toBeLessThanOrEqual(fit.cardBottom);
  expect(fit.overflow).toBeLessThanOrEqual(1);
  expect(fit.gap).toBeLessThanOrEqual(2);
});
