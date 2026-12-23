import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../src/files";
import { expect, test, type Locator, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl, type PoolConfig } from "./fixtures/seal-pool";
import { unlockAccount } from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { fundedSealPool } from "./fixtures/funded-pool";
import { navigateMobile } from "./mobile-navigation";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };

const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
/** The mock pool with a production-style relayer: a pinned key, no discovery. */
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;
const usdc = mock.walletDeployment.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
/** Idle USDC: a share is one unit of the token, so a 0.05 USDC relay fee is 50,000 shares. */
const RELAY_FEE = 50_000n;
/** The same transfer when it also commits the pool's root, as a claim soon after sending does. */
const FRESH_FEE = 60_000n;

/** A relayer (the wire's info and transfer quote) that quotes transfers; nothing is submitted. */
async function relayer(page: Page) {
  const asked: { operation: string; notes?: number }[] = [];
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  await page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
    if (path !== "/relay/quote") return route.fulfill({ status: 404 });
    const body = route.request().postDataJSON();
    asked.push({ operation: body.operation, notes: body.notes });
    return route.fulfill({
      json: {
        ...transferQuote.body,
        ...common,
        feePosition: body.feePosition,
        // As the relayer does: the quote answers whether it prices the inline commit.
        newRoot: Boolean(body.newRoot),
        fee: String(body.newRoot ? FRESH_FEE : RELAY_FEE),
        deadline: String(Math.floor(Date.now() / 1000) + 120),
      },
    });
  });
  return asked;
}

/** A funded USDC account, unlocked on the Transfers page. */
async function fundedAccount(page: Page, balance = 25) {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  const asked = await relayer(page);
  await installPool(page, deployment);
  const commitment = await page.evaluate(
    async ({ config, position, shares }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, shares);
    },
    {
      config: { ...deployment, rpcUrl },
      position: usdc.id,
      shares: String(balance * 1_000_000),
    },
  );
  // A root holds the note: the fees alone.
  await fundedSealPool(page, deployment, BigInt(commitment), undefined, {
    committed: true,
  });
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toContainText(
    `$${balance.toLocaleString("en-US")}.00`,
  );
  if ((page.viewportSize()?.width ?? 1440) < 760)
    await navigateMobile(page, "Shielded transfers");
  else
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
      .first()
      .click();
  // Two other people's SEAL addresses: each takes either kind of payment, as the sender chooses.
  const viewingPublicKey = xwingPublicKey(
    new Uint8Array(32).fill(7),
    "viewing",
  );
  const to = paymentAddress({
    spendKeyHash: 123n,
    viewingPublicKey,
  });
  const direct = paymentAddress({
    spendKeyHash: 789n,
    viewingPublicKey,
  });
  return { asked, to, direct };
}

const terms = (page: Page) =>
  page.getByRole("complementary", { name: "Transaction review" });

/** The review's terms as "label value" lines. */
async function lines(page: Page) {
  return terms(page)
    .locator(".swap-detail")
    .evaluateAll((rows) =>
      rows.map((row) =>
        [row.querySelector("dt"), row.querySelector("dd")]
          .map((cell) => cell?.textContent?.trim())
          .join(" "),
      ),
    );
}

/** The Transfers page's send card. */
const card = (page: Page) => page.getByRole("tabpanel", { name: "Send" });
/** One of the send card's two kinds of payment. */
const kind = (page: Page, name: "Reclaimable" | "Direct") =>
  card(page)
    .getByRole("group", { name: "How it arrives" })
    .getByRole("radio", { name: new RegExp(`^${name}`) });

/** Enters the recipient: a recognised address shows as a chip, which Change reopens. */
async function sendTo(page: Page, to: string) {
  const field = card(page).getByLabel("To", { exact: true });
  const change = card(page).getByRole("button", { name: "Change recipient" });
  await expect(field.or(change).first()).toBeVisible();
  if (await change.isVisible()) await change.click();
  await field.fill(to);
}

async function review(page: Page, to: string, amount: string) {
  await sendTo(page, to);
  await card(page).getByLabel("Amount", { exact: true }).fill(amount);
  await card(page)
    .getByRole("button", { name: /^Review transfer/ })
    .click();
}

/** Closes the review, back to the card. */
const close = (page: Page) =>
  page
    .getByRole("dialog")
    .getByRole("button", { name: /^(Back|Close dialog)$/ })
    .click();

const shotDir = process.env.SEAL_SEND_FEES_SHOTS;
/** With SEAL_SEND_FEES_SHOTS=<dir>: the page, or on a phone the screen with `part` in view. */
const shot = async (page: Page, name: string, part?: Locator) => {
  if (!shotDir) return;
  const phone = (page.viewportSize()?.width ?? 1440) < 760;
  if (phone && part) await part.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shotDir}/${name}.png`, fullPage: !phone });
};

test("a payment arrives whole: the fees, a reclaimable payment's claim fee too, come on top", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const width = Number(process.env.SEAL_SEND_FEES_WIDTH ?? "1440");
  await page.setViewportSize({ width, height: width < 760 ? 844 : 1000 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { asked, to, direct } = await fundedAccount(page);
  const phone = width < 760 ? "phone-" : "";

  // To a payment address, reclaimable: they receive 10, and the payment carries their claim fee.
  await card(page).getByRole("button", { name: "Transfer asset" }).click();
  const assets = page.getByRole("listbox", { name: "Transfer asset" });
  await expect(assets.getByRole("option")).toHaveCount(1);
  await assets.getByRole("option", { name: /USDC/ }).click();
  await sendTo(page, to);
  // Every SEAL address takes both kinds: reclaimable unless the sender picks direct.
  await expect(kind(page, "Reclaimable")).toBeChecked();
  await review(page, to, "10");
  await expect(terms(page)).toContainText("Total", { timeout: 30_000 });
  // A phone review fills the page. A docked review has a plain border.
  const panel = page.locator(".modal", { has: terms(page) });
  expect(
    await panel.evaluate((element) => {
      const style = getComputedStyle(element);
      const probe = document.createElement("i");
      probe.style.color = "var(--border)";
      element.append(probe);
      const plain = getComputedStyle(probe).color;
      probe.remove();
      return [
        style.backgroundImage,
        style.borderTopWidth === "0px"
          ? "borderless"
          : style.borderTopColor === plain,
      ];
    }),
  ).toEqual(["none", width <= 760 ? "borderless" : true]);
  const paymentAddress = page.locator(".review-payment-address");
  await expect(paymentAddress.locator(".seal-address-chip")).toHaveAttribute(
    "title",
    to,
  );
  await paymentAddress.getByRole("button", { name: "Copy address" }).click();
  await expect(
    paymentAddress.getByRole("button", { name: "Copied" }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(to);
  await page
    .getByRole("textbox", { name: "Recipient name (optional)" })
    .fill("Unsaved recipient");
  expect(await lines(page)).toEqual([
    "They receive 10 USDC",
    "Relay fee 0.05 USDC",
    "Their claim fee 0.072 USDC",
    "Total 10.122 USDC",
    "Position shares sent 10.072",
    "Public Only that a private payment happened",
    "Proof Generated on this device",
  ]);
  await expect(terms(page)).toContainText(
    "Their claim fee is today’s quote plus 20%. Any left over is theirs.",
  );
  const explanation = terms(page).getByRole("button", {
    name: /Their claim fee is today’s quote/,
  });
  await expect(explanation).toHaveAccessibleDescription(
    /the rest comes out of the payment/,
  );
  await explanation.click();
  await expect(page.getByRole("tooltip")).toContainText(
    "the rest comes out of the payment",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toBeHidden();
  // The claim is a relayed transfer in this position too, quoted with the root it may commit.
  expect(asked).toContainEqual({ operation: "transfer" });
  expect(asked.every(({ operation }) => operation === "transfer")).toBe(true);
  // Nothing to choose: they always get the amount.
  await expect(terms(page).getByRole("radio")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
  await shot(page, `${phone}review-reclaimable`, terms(page));

  // Direct: no claim, so only the relay fee comes on top. It is a relayed transfer too, at the
  // same quote.
  await close(page);
  await sendTo(page, direct);
  await kind(page, "Direct").check();
  await review(page, direct, "10");
  await expect(terms(page)).toContainText("Total", { timeout: 30_000 });
  await expect(paymentAddress.locator(".seal-address-chip")).toHaveAttribute(
    "title",
    direct,
  );
  await expect(
    page.getByRole("textbox", { name: "Recipient name (optional)" }),
  ).toHaveValue("");
  expect(await lines(page)).toEqual([
    "They receive 10 USDC",
    "Relay fee 0.05 USDC",
    "Total 10.05 USDC",
    "Position shares sent 10",
    "Public Only that a private payment happened",
    "Proof Generated on this device",
  ]);
  await expect(terms(page)).not.toContainText("claim fee");
  await shot(page, `${phone}review-direct`, terms(page));

  // Max: the whole balance, less both fees.
  await close(page);
  await sendTo(page, to);
  await kind(page, "Reclaimable").check();
  await card(page)
    .getByRole("button", { name: /^Private:/ })
    .click();
  await expect(card(page).getByLabel("Amount", { exact: true })).toHaveValue(
    "25",
  );
  await review(page, to, "25");
  await expect(terms(page)).toContainText("Total", { timeout: 30_000 });
  expect((await lines(page)).slice(0, 4)).toEqual([
    "They receive 24.878 USDC",
    "Relay fee 0.05 USDC",
    "Their claim fee 0.072 USDC",
    "Total 25 USDC",
  ]);
  await expect(page.getByText("Your whole balance, less fees")).toBeVisible();
  await shot(page, `${phone}review-max`, terms(page));

  // Any other amount the fees don't fit is refused, with the most that can be sent.
  await close(page);
  await review(page, to, "24.95");
  await expect(
    page.getByText("After fees, you can send at most 24.878 USDC."),
  ).toBeVisible({ timeout: 30_000 });

  // As a link: whoever opens it receives 10 too, with the same fees on top.
  await close(page);
  await card(page).getByRole("button", { name: "As a link" }).click();
  await card(page).getByLabel("Amount", { exact: true }).fill("10");
  await card(page)
    .getByRole("button", { name: /^Review/ })
    .click();
  await expect(terms(page)).toContainText("Total", { timeout: 30_000 });
  expect((await lines(page)).slice(0, 4)).toEqual([
    "They receive 10 USDC",
    "Relay fee 0.05 USDC",
    "Their claim fee 0.072 USDC",
    "Total 10.122 USDC",
  ]);
  await shot(page, `${phone}review-link`, terms(page));
});

test("the payment link cap includes the claim fee carried by the link", async ({
  page,
}) => {
  await fundedAccount(page, 1010);
  await card(page).getByRole("button", { name: "As a link" }).click();
  // A further 0.072 USDC for the claim would put this over the 1,000 USDC cap.
  await card(page).getByLabel("Amount", { exact: true }).fill("999.95");
  await card(page)
    .getByRole("button", { name: /^Review/ })
    .click();
  await expect(
    page.getByText(/A link can hold at most 1000 USDC/),
  ).toBeVisible();
});

test("the send card is the only form: a kind is only picked, and Review shows the one picked", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { to } = await fundedAccount(page);
  await sendTo(page, to);
  await card(page).getByLabel("Amount", { exact: true }).fill("10");
  const dialog = page.getByRole("dialog");
  const arrives = page.getByRole("group", { name: "How it arrives" });
  // One place to fill the send in: the card, with who submits it too. Nothing docked beside it.
  await expect(arrives).toHaveCount(1);
  await expect(
    card(page).getByRole("group", { name: "Submit with" }),
  ).toBeVisible();
  await expect(dialog).toHaveCount(0);
  // The card has grown to its full height before the picture.
  if (shotDir) await page.waitForTimeout(1_000);
  await shot(page, "send-card");

  // A click on a kind's card only picks it: no review opens.
  const pick = (name: "Reclaimable" | "Direct") =>
    card(page).locator(".send-choice label", { hasText: name }).click();
  for (const [picked, other] of [
    ["Direct", "Reclaimable"],
    ["Reclaimable", "Direct"],
  ] as const) {
    await pick(picked);
    await expect(kind(page, picked)).toBeChecked();
    await expect(kind(page, other)).not.toBeChecked();
    await expect(dialog).toHaveCount(0);
  }

  // Review shows only the selected payment. Back returns to the same draft.
  await pick("Direct");
  const review = card(page).getByRole("button", { name: /^Review transfer/ });
  await review.click();
  await expect(dialog).toHaveAccessibleName("Review direct payment");
  await expect(arrives).toHaveCount(0);
  await expect(terms(page)).toContainText("Total", { timeout: 30_000 });
  await close(page);
  await expect(kind(page, "Direct")).toBeChecked();
  await expect(card(page).getByLabel("Amount", { exact: true })).toHaveValue(
    "10",
  );
  await pick("Reclaimable");
  await expect(kind(page, "Reclaimable")).toBeChecked();
  await expect(dialog).toHaveCount(0);
  await review.click();
  await expect(dialog).toHaveAccessibleName("Review reclaimable payment");
  await expect(terms(page)).toContainText("Their claim fee", {
    timeout: 30_000,
  });

  // Its ✕ leaves the card alone on the page, as entered.
  await close(page);
  await expect(dialog).toHaveCount(0);
  await expect(arrives).toHaveCount(1);
  await expect(kind(page, "Reclaimable")).toBeChecked();
  await expect(card(page).getByLabel("Amount", { exact: true })).toHaveValue(
    "10",
  );
});
