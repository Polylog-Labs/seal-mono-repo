import sepolia from "../../../config/sepolia/testnet-config.json" with { type: "json" };
import { encodePaymentLink } from "../src/seal-payments";
import mock from "../test-support/fork-deployment.ts";
import {
  openPage,
  saveLockedAccount,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { fundedAccount } from "./fixtures/phone-reviews";
import { installPool } from "./fixtures/seal-pool";
import { expect, test, type Page } from "./fixtures/test";

test.beforeEach(async ({ page }, info) => {
  if (info.project.name !== "Safari") await mockAppleBridge(page);
});

// A link holds its expiry in whole seconds.
const expires = (Math.floor(Date.now() / 1000) + 86_400) * 1000;
const code = encodePaymentLink(
  {
    format: "seal-payment",
    stack: "hash-based",
    chainId: sepolia.chainId,
    pool: sepolia.pool,
    kind: "link",
    position: sepolia.sealPool.positions.find(
      (p) => p.symbol === "USDC" && p.mode === "idle",
    )!.id,
    shares: "25000000",
    commitment: `0x${"ab".repeat(32)}`,
    pending: {
      recipientPk: `0x${"11".repeat(32)}`,
      refundPk: `0x${"22".repeat(32)}`,
      rho: [1, 2, 3, 4, 5, 6, 7],
    },
    linkSk: [7, 8, 9, 10, 11, 12, 13, 14],
  },
  expires,
);

/** The relayer's dispenser, with an easy puzzle. Returns what the app asked of it. */
async function dispenser(page: Page, remaining = 1) {
  const asked: string[] = [];
  // The dispenser imports the committed deployment, which the wallet's mocked one would replace.
  await page.route(/\/config\/sepolia\/testnet-config\.json/, (route) =>
    route.continue(),
  );
  await page.route(sepolia.relayerUrl + "/relay/testnet/**", async (route) => {
    const url = new URL(route.request().url());
    const step = url.pathname.split("/").pop()!;
    const body = route.request().postDataJSON();
    asked.push(step + (body ? `:${body.app}` : url.search));
    const json =
      step === "status"
        ? { chainId: sepolia.chainId, pool: sepolia.pool, remaining }
        : step === "challenge"
          ? { seed: "ab".repeat(32), bits: 12, until: Date.now() + 600_000 }
          : { code, expires };
    await route.fulfill({
      json,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  return asked;
}

test("an empty iPhone account gets test tokens from the links kept for the app @app", async ({
  page,
}, info) => {
  await installPool(page, mock);
  await saveLockedAccount(page, mock);
  const asked = await dispenser(page);
  await page.goto("/");
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$0\.00/);
  const tokens = page.getByRole("region", { name: "Get test tokens" });
  if (info.project.name !== "iPhone") {
    await openPage(page, "Settings");
    await expect(page.locator(".settings-page")).toBeVisible();
    await expect(tokens).toHaveCount(0);
    expect(asked).toEqual([]);
    return;
  }
  const get = tokens.getByRole("button", { name: "Get test tokens" });
  await expect(get).toBeVisible();
  await shot(page, "iPhone-TestTokens");
  await get.click();
  await expect(
    page.getByRole("dialog", { name: "Claim a payment" }),
  ).toBeVisible();
  expect(new Set(asked)).toEqual(
    new Set(["status?app=true", "challenge:true", "redeem:true"]),
  );
  // iOS can stop the app before the claim. The link it earned must survive that.
  expect(
    await page.evaluate(
      (key) => !!localStorage.getItem(key),
      "seal:dispenser:" + sepolia.pool.toLowerCase(),
    ),
  ).toBe(true);
});

test("a funded account finds test tokens in Settings only, and sees when none are left @ios", async ({
  page,
}) => {
  await fundedAccount(page);
  // After it, since it routes the whole relayer.
  await dispenser(page, 0);
  const tokens = page.getByRole("region", { name: "Get test tokens" });
  await expect(tokens).toHaveCount(0);
  await openPage(page, "Settings");
  await tokens.scrollIntoViewIfNeeded();
  await expect(tokens).toContainText("No test tokens left right now.");
  await expect(
    tokens.getByRole("button", { name: "Check again" }),
  ).toBeVisible();
  await shot(page, "iPhone-TestTokensEmpty");
});
