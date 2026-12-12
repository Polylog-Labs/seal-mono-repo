import { xwingPublicKey } from "@seal-pool/sdk";
import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { paymentAddress } from "../src/files";
import { installPool, rpcUrl, type PoolConfig } from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import { unlockAccount } from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { testXWingKey } from "../test-support/xwing-key";

const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
/** The mock pool with a relayer that takes transfers: the send's review is a click away. */
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;

/**
 * A payment request for an asset held only in Aave (deposits earn by default, so most balances
 * are there): the send panel pays from the Aave position, not an empty Idle one, and an Idle
 * picked by hand names where the funds are, with a switch back.
 */
const aave = mock.walletDeployment.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "aave",
)!;

/** Someone else's address. */
const to = paymentAddress({
  spendKeyHash: 123n,
  viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
});

const requestHash = (amount: string) =>
  `#request=${encodeURIComponent(
    JSON.stringify({
      version: 1,
      chainId: mock.chainId,
      deploymentId: mock.deploymentId,
      token: "USDC",
      amount,
      recipient: to,
    }),
  )}`;

/** The account holds 25 USDC, all of it in the Aave position. */
async function aaveOnly(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.route(`${RELAYER}/**`, (route) =>
    new URL(route.request().url()).pathname === "/relay/info"
      ? route.fulfill({
          json: {
            transport: "private-queue",
            mode: "test-subsidy",
            chainId: String(mock.chainId),
            pool: mock.pool,
            submissionKey: KEY,
            operations: ["transfer", "direct", "settle", "withdraw"],
          },
        })
      : route.fulfill({ status: 404 }),
  );
  await installPool(page, deployment);
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000000000");
    },
    { config: { ...deployment, rpcUrl }, position: aave.id },
  );
  await fundedSealPool(page, deployment, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toContainText("$25.00");
}

const panel = (page: Page) => page.locator(".transaction-form").first();
const from = (page: Page) =>
  panel(page).getByRole("group", { name: /^From position/ });

test("a payment request for USDC held only in Aave pays from Aave", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await aaveOnly(page);

  await page.evaluate((hash) => {
    location.hash = hash;
  }, requestHash("12"));

  await expect(panel(page).getByLabel("Amount to send")).toHaveValue("12");
  await expect(
    from(page).getByRole("button", { name: "Aave" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toContainText("Available balance25");
  await expect(panel(page)).not.toContainText(
    "Amount exceeds the available balance.",
  );
  const submit = panel(page).getByRole("button", { name: /^Review transfer/ });
  await expect(submit).toBeEnabled();

  // Idle by hand: the panel says where the USDC is, and switches back in one tap.
  await from(page).getByRole("button", { name: "Idle" }).click();
  await expect(submit).toBeDisabled();
  const note = panel(page).locator(".funds-shortfall");
  await expect(note).toContainText("Your Aave position has 25 USDC.");
  await expect(panel(page)).not.toContainText(
    "Amount exceeds the available balance.",
  );
  await note.getByRole("button", { name: "Switch to Aave" }).click();
  await expect(
    from(page).getByRole("button", { name: "Aave" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(submit).toBeEnabled();

  // More than the account holds: only then does it exceed the balance.
  await panel(page).getByLabel("Amount to send").fill("30");
  await expect(panel(page)).toContainText(
    "Amount exceeds the available balance.",
  );
  await expect(submit).toBeDisabled();
  expect(errors).toEqual([]);
});
