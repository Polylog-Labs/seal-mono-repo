import sepolia from "../../../config/sepolia/testnet-config.json" with { type: "json" };
import { encodePaymentLink } from "../src/seal-payments";
import { forkDeployment } from "../test-support/fork-deployment.ts";
import {
  openPage,
  saveLockedAccount,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { fundedAccount } from "./fixtures/phone-reviews";
import { servePool } from "./fixtures/seal-pool";
import { expect, test, type Page } from "./fixtures/test";

test.beforeEach(async ({ page }, info) => {
  if (info.project.name !== "Safari") await mockAppleBridge(page);
});

// Match the dispenser's Sepolia pool and positions. All RPCs are intercepted.
async function emptyAccount(page: Page) {
  const deployment = forkDeployment(sepolia);
  await servePool(page, deployment);
  await saveLockedAccount(page, deployment);
  await page.goto("/");
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$0\.00/);
}

// A link holds its expiry in whole seconds.
const expires = (Math.floor(Date.now() / 1000) + 86_400) * 1000;
function paymentCode(symbol: "USDC" | "USDT") {
  return encodePaymentLink(
    {
      format: "seal-payment",
      stack: "hash-based",
      chainId: sepolia.chainId,
      pool: sepolia.pool,
      kind: "link",
      position: sepolia.sealPool.positions.find(
        (p) => p.symbol === symbol && p.mode === "idle",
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
}

/** The relayer's dispenser, with an easy puzzle. Returns what the app asked of it. */
async function dispenser(page: Page, remaining = 1) {
  const asked: string[] = [];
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
          : { code: paymentCode("USDC"), expires };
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
  const asked = await dispenser(page);
  await emptyAccount(page);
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
  await expect(tokens.getByRole("group", { name: "Choose asset" })).toHaveCount(
    0,
  );
  await shot(page, "iPhone-TestTokens");
  await get.click();
  await expect(
    page.getByRole("dialog", { name: "Claim a payment" }),
  ).toContainText("25 USDC");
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

test("Sepolia Settings requests the chosen test asset and never substitutes another @ios", async ({
  page,
}) => {
  const calls: string[] = [];
  await page.route(sepolia.relayerUrl + "/relay/testnet/**", async (route) => {
    const url = new URL(route.request().url());
    const step = url.pathname.split("/").pop()!;
    const body = route.request().postDataJSON();
    const asset = body?.asset ?? url.searchParams.get("asset");
    calls.push(step + ":" + asset);
    expect(body ? body.app : url.searchParams.get("app")).toBe(
      body ? true : "true",
    );
    const json =
      step === "status"
        ? {
            chainId: sepolia.chainId,
            pool: sepolia.pool,
            remaining: asset === "USDT" ? 0 : 1,
          }
        : step === "challenge"
          ? { seed: "ab".repeat(32), bits: 12, until: Date.now() + 600_000 }
          : { code: paymentCode("USDC"), expires };
    await route.fulfill({
      json,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  await emptyAccount(page);
  await openPage(page, "Settings");
  const panel = page.getByRole("region", { name: "Get test tokens" });
  const options = panel.getByRole("group", { name: "Choose asset" });
  const get = panel.getByRole("button", { name: "Get test tokens" });
  await expect(options.getByRole("button", { name: "Either" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(get).toBeVisible();
  await options.getByRole("button", { name: "USDT" }).click();
  await expect(panel).toContainText("No test USDT available right now.");
  await expect(get).toHaveCount(0);
  await options.getByRole("button", { name: "USDC" }).click();
  await expect(get).toBeVisible();
  await expect(panel).toContainText("Get a payment link for test USDC.");
  await shot(page, "iPhone-ClaimAsset");
  await get.click();
  await expect(
    page.getByRole("dialog", { name: "Claim a payment" }),
  ).toContainText("25 USDC");
  expect(calls).toContain("status:USDT");
  expect(calls).toContain("status:USDC");
  expect(calls.filter((c) => !c.startsWith("status:"))).toEqual([
    "challenge:USDC",
    "redeem:USDC",
  ]);
});

test("a saved test payment survives changing assets after a lost response @ios", async ({
  page,
}) => {
  let assigned: string | undefined;
  let redemptions = 0;
  await page.route(sepolia.relayerUrl + "/relay/testnet/**", async (route) => {
    const body = route.request().postDataJSON();
    const headers = { "Access-Control-Allow-Origin": "*" };
    if (!body)
      return route.fulfill({
        headers,
        json: { chainId: sepolia.chainId, pool: sepolia.pool, remaining: 1 },
      });
    if (assigned) {
      expect(body.token).toBe(assigned);
      return route.fulfill({
        headers,
        json: { code: paymentCode("USDT"), expires },
      });
    }
    expect(body.asset).toBe("USDT");
    if (body.nonces) {
      assigned = body.token;
      redemptions++;
      return route.abort();
    }
    await route.fulfill({
      headers,
      json: { seed: "ab".repeat(32), bits: 12, until: Date.now() + 600_000 },
    });
  });
  await emptyAccount(page);
  await openPage(page, "Settings");
  const panel = page.getByRole("region", { name: "Get test tokens" });
  await panel.getByRole("button", { name: "USDT" }).click();
  await panel.getByRole("button", { name: "Get test tokens" }).click();
  await expect(panel).toContainText("Couldn’t get your test tokens");
  await panel.getByRole("button", { name: "USDC" }).click();
  await expect(panel).toContainText("25 test USDT");
  await expect(
    page.getByRole("dialog", { name: "Claim a payment" }),
  ).toHaveCount(0);
  await panel.getByRole("button", { name: "Claim to my balance" }).click();
  await expect(
    page.getByRole("dialog", { name: "Claim a payment" }),
  ).toContainText("25 USDT");
  expect(redemptions).toBe(1);
});
