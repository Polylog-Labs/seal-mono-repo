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

/**
 * "Send to several" in the app: an account holding one 25 USDC note, on a deployment that
 * settles batches, opens the group from the Transfers card and reviews two 10 USDC payments.
 * Each needs a note of its own, so only one fits, and the review says so. Its free notes and
 * shares are the account's own (`SealAccount.freeNotes`, `previewWithdraw`), and each tier's fee
 * comes from its own quote of the mocked relayer. Nothing is sent.
 */
const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
  sealPool: {
    ...mock.sealPool,
    batchSettlement: "0x00000000000000000000000000000000000000b5",
  },
} as unknown as PoolConfig;
const usdc = mock.walletDeployment!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const TIER_FEE: Record<number, string> = {
  4: "160000",
  8: "60000",
  16: "40000",
};
const to = (seed: number) =>
  paymentAddress({
    spendKeyHash: BigInt(seed),
    viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(seed), "viewing"),
  });

async function relayer(page: Page) {
  /** Each batch quote request: one answer holds every tier and wait. */
  const quotes: { newRoot: boolean }[] = [];
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  const now = () => Math.floor(Date.now() / 1000);
  await page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({
        json: {
          ...relayInfo.body,
          ...common,
          batch: {
            slots: 16,
            operations: ["transfer", "withdraw"],
            tiers: [4, 8, 16],
            defaultTier: 8,
            windows: [3600, 14400, 43200],
          },
        },
      });
    if (path === "/relay/batch")
      return route.fulfill({ json: { enabled: false, reason: "off" } });
    if (path !== "/relay/quote") return route.fulfill({ status: 404 });
    const body = route.request().postDataJSON();
    let ids = 0;
    const quote = (tier?: 4 | 8 | 16, window?: number) => ({
      ...transferQuote.body,
      ...common,
      id: `${quotes.length}${(++ids).toString(16).padStart(2, "0")}`.padStart(
        64,
        "0",
      ),
      feePosition: body.feePosition,
      newRoot: Boolean(body.newRoot),
      fee: tier ? TIER_FEE[tier] : "400000",
      deadline: String(now() + (window ?? 120)),
      ...(tier ? { route: "batch", tier, sizeClass: 393_216 } : {}),
    });
    if (body.route !== "batch") return route.fulfill({ json: quote() });
    // The batch route answers every tier at every wait at once.
    quotes.push({ newRoot: Boolean(body.newRoot) });
    return route.fulfill({
      json: {
        quotes: ([4, 8, 16] as const).flatMap((tier) =>
          [3600, 14400, 43200].map((window) => ({
            window,
            quote: quote(tier, window),
          })),
        ),
      },
    });
  });
  return quotes;
}

test("the Transfers card sends to several in one batch, each payment with its own note", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const quotes = await relayer(page);
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await page.route("https://ethereum-rpc.publicnode.com/**", (route) =>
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
  await card
    .getByRole("button", { name: "Send to several in one batch" })
    .click();
  const group = card.getByRole("form", { name: "Send to several" });
  for (const i of [1, 2]) {
    await group.getByRole("textbox", { name: `Recipient ${i}` }).fill(to(i));
    await group.getByRole("textbox", { name: `Amount ${i}` }).fill("10");
  }
  await group.getByRole("button", { name: "Review 2 payments" }).click();
  const review = card.getByRole("region", { name: "Review payments" });
  const tiers = review.getByRole("radiogroup", {
    name: "Cheaper if you can wait",
  });
  // Two payments: the relayer's default tier.
  await expect(tiers.getByRole("radio", { name: /Standard/ })).toBeChecked();
  await expect(tiers.locator('[data-tier="8"]')).toContainText(
    "0.06 USDC each · saves 85%",
    { timeout: 30_000 },
  );
  // One 25 USDC note: only one of the two payments has a note of its own.
  await expect(review.getByRole("note")).toHaveText(
    "1 of 2 fit: each send in a batch needs its own notes, and your free notes cover only these. Send the rest after these settle, when their change is free again.",
  );
  await expect(review.locator('[data-row="1"]')).toContainText(
    "Doesn’t fit: needs notes freed first",
  );
  await expect(
    review.getByRole("button", { name: "Send 1 in a batch" }),
  ).toBeEnabled();
  // Every tier's fee from one batch answer.
  expect(quotes).toEqual([{ newRoot: false }]);
  // A three-column tier can squeeze its name to zero as fees arrive on a narrow card.
  await page.setViewportSize({ width: 320, height: 720 });
  const labels = tiers.locator(".review-batch-tier");
  await expect(labels).toHaveCount(3);
  for (const tier of await labels.all()) {
    const description = (await tier.locator("small").boundingBox())!;
    const fee = (await tier.locator(".review-batch-fee").boundingBox())!;
    expect(fee.y).toBeGreaterThanOrEqual(description.y + description.height);
    expect(await tier.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  }
  await review.getByRole("button", { name: "Edit payments" }).click();
  await expect(group).toBeVisible();
  await expect(group.getByRole("heading")).toBeInViewport();
  const amount = group.getByRole("textbox", { name: "Amount 1" });
  const before = (await group.boundingBox())!.height;
  await amount.fill("0.123456");
  expect(
    await amount.evaluate((input) => input.scrollWidth <= input.clientWidth),
  ).toBe(true);
  expect((await group.boundingBox())!.height).toBe(before);
  await card.getByRole("button", { name: "Send to one recipient" }).click();
  await expect(
    card.getByRole("button", { name: /^Review transfer/ }),
  ).toBeVisible();
});
