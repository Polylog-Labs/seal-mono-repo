import { expect, test, type Page } from "./fixtures/test";
import info from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import quote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-consolidate.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };
import { fundedSealPool } from "./fixtures/funded-pool";
import mock from "../test-support/fork-deployment.ts";
import { installPool, rpcUrl, type PoolConfig } from "./fixtures/seal-pool";
import { unlockAccount } from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { testXWingKey } from "../test-support/xwing-key";

/**
 * The Transfers page's notes card, in the real app over a fixture pool: hidden when every balance
 * fits one action, a verdict per balance when one doesn't. Notes are like bills: having many is fine; combining is for using all of a balance
 * in one action.
 */
const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;
const position = (symbol: string, mode: "idle" | "aave") =>
  mock.walletDeployment.positions.find(
    (p) => p.symbol === symbol && p.mode === mode,
  )!.id;
const USDC_AAVE = position("USDC", "aave");
const USDT_IDLE = position("USDT", "idle");
const USDT_AAVE = position("USDT", "aave");
/** `tokens` of `position` in shares: an idle share is one token unit (6 decimals); an Aave share
 * has 12 decimals, and the funded pool's Aave vaults make one share worth one token and hold
 * 1,000 of each, so no position holds more. */
const shares = (position: string, tokens: string) =>
  (
    BigInt(Math.round(Number(tokens) * 100)) *
    (BigInt(position) >> 160n ? 10n ** 10n : 10n ** 4n)
  ).toString();
/** A combine step's fee: 0.1 token. */
const feePerStep = (position: string) => BigInt(shares(position, "0.1"));

const shotDir = process.env.SEAL_COMBINE_NOTES_SHOTS;
/** With SEAL_COMBINE_NOTES_SHOTS=<dir>: the window as it is, and the card alone. */
const shot = async (page: Page, name: string) => {
  if (!shotDir) return;
  await page.screenshot({ path: `${shotDir}/${name}.png` });
  if (await card(page).isVisible())
    await card(page).screenshot({ path: `${shotDir}/${name}-card.png` });
};

/**
 * A relayer that quotes a combine's steps: its merges (consolidate) and the split that joins the
 * last two notes (transfer), each at the fee per step. Nothing is ever submitted.
 */
async function relayer(page: Page) {
  const asked: string[] = [];
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  await page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({ json: { ...info.body, ...common } });
    if (path !== "/relay/quote") return route.fulfill({ status: 404 });
    const body = route.request().postDataJSON();
    if (body.operation !== "consolidate" && body.operation !== "transfer")
      return route.fulfill({ status: 400 });
    asked.push(body.feePosition);
    return route.fulfill({
      json: {
        ...(body.operation === "transfer" ? transferQuote : quote).body,
        ...common,
        feePosition: body.feePosition,
        newRoot: Boolean(body.newRoot),
        fee: String(feePerStep(body.feePosition)),
        deadline: String(Math.floor(Date.now() / 1000) + 120),
      },
    });
  });
  return asked;
}

async function openAccount(
  page: Page,
  notes: [string, string][],
  total: RegExp,
) {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: {
        quotes: {
          USDC: { usd: 1, updatedAt: Date.now() },
          USDT: { usd: 1, updatedAt: Date.now() },
        },
      },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  const asked = await relayer(page);
  await installPool(page, deployment);
  const made = await page.evaluate(
    async ({ config, notes }) => {
      const path = "/e2e/fixtures/notes-account.ts";
      const { notesAccountFixture } = await import(/* @vite-ignore */ path);
      return notesAccountFixture(config, notes);
    },
    {
      config: { ...deployment, rpcUrl },
      notes: notes.map(([position, tokens]) => ({
        position,
        shares: shares(position, tokens),
      })),
    },
  );
  await fundedSealPool(page, deployment, made.commitments.map(BigInt));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(total, {
    timeout: 60_000,
  });
  return asked;
}

/** The same account, on the Transfers page. */
async function openTransfers(
  page: Page,
  notes: [string, string][],
  total: RegExp,
) {
  const asked = await openAccount(page, notes, total);
  await page
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .first()
    .click();
  await expect(
    page.getByRole("region", { name: "Your transfers" }),
  ).toBeVisible();
  return asked;
}

const card = (page: Page) => page.getByRole("region", { name: "Your notes" });
/** Each balance's row: name, notes and value, then its verdict. */
const rows = (page: Page) =>
  card(page)
    .getByRole("list", { name: "Notes by balance" })
    .getByRole("listitem");

test("with every balance usable in one action, there is no notes card", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openTransfers(
    page,
    [
      [USDC_AAVE, "500"],
      [USDC_AAVE, "397.34"],
      [USDT_AAVE, "489.77"],
    ],
    /^\$1,387\.11/,
  );
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Combine/ })).toHaveCount(0);
});

test("the overview's Positions and notes lists every balance's notes and reviews a combine in its panel", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openAccount(
    page,
    [
      [USDC_AAVE, "500"],
      [USDC_AAVE, "397.34"],
      ...["40", "25", "15", "10", "6", "3.69"].map(
        (tokens) => [USDT_IDLE, tokens] as [string, string],
      ),
      [USDT_AAVE, "489.77"],
    ],
    /^\$1,486\.80/,
  );
  await page.getByText("Positions and notes", { exact: true }).click();
  const notes = card(page);
  await expect(notes).toBeVisible();
  // Every balance, including those that don't need combining.
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).nth(0)).toContainText("USDT · Idle");
  await expect(rows(page).nth(2)).toContainText("No need to combine");
  const ticket = page.getByRole("heading", { name: "Convert idle / Aave" });
  await expect(ticket).toBeVisible();
  await notes
    .getByRole("button", { name: "Combine 6 USDT · Idle notes into 1" })
    .click();
  // The review takes the conversion ticket's place: no dialog.
  const panel = page.getByRole("region", { name: "Review combining" });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(ticket).toHaveCount(0);
  await expect(panel).toContainText("6 notes → 1");
  await expect(
    panel.getByRole("button", { name: "Combine notes" }),
  ).toBeVisible();
  const summary = page.getByText("Positions and notes", { exact: true });
  await summary.click();
  await expect(panel).toBeHidden();
  await summary.click();
  await expect(panel).toBeVisible();
  await shot(page, "overview-review");
  // Closing it brings the conversion ticket back.
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(ticket).toBeVisible();
  await expect(panel).toHaveCount(0);
});

for (const width of [1440, 390])
  test(`a balance spread over many notes gets a verdict and a combine at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 760 ? 844 : 1050 });
    const asked = await openTransfers(
      page,
      [
        [USDC_AAVE, "500"],
        [USDC_AAVE, "397.34"],
        ...["40", "25", "15", "10", "6", "3.69"].map(
          (tokens) => [USDT_IDLE, tokens] as [string, string],
        ),
        [USDT_AAVE, "489.77"],
      ],
      /^\$1,486\.80/,
    );
    await expect(card(page)).toContainText(
      "Each balance is held as notes, like bills in a wallet. Having many is fine.",
    );
    await expect(card(page)).toContainText(
      "A limit order holds whole notes, so a note the size of an order you plan is worth keeping.",
    );
    // The balance to combine first, then the others, each with its verdict.
    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).nth(0)).toContainText("USDT · Idle");
    await expect(rows(page).nth(0)).toContainText("6 notes · $99.69");
    await expect(rows(page).nth(0)).toContainText(
      "Combine to use all of it in one action",
    );
    await expect(rows(page).nth(0)).toContainText(
      "One action can use up to $65.00 now.",
    );
    await expect(rows(page).nth(1)).toContainText("USDC · Aave");
    await expect(rows(page).nth(1)).toContainText("2 notes · $897.34");
    await expect(rows(page).nth(1)).toContainText("No need to combine");
    await expect(rows(page).nth(2)).toContainText("USDT · Aave");
    await expect(rows(page).nth(2)).toContainText("1 note · $489.77");
    await expect(rows(page).nth(2)).toContainText("No need to combine");
    // Only the balance that needs it can be combined.
    await expect(
      card(page).getByRole("button", { name: /^Combine/ }),
    ).toHaveCount(1);
    await expect(card(page)).toContainText(
      "Its fee comes from the balance you combine.",
    );
    await expect(card(page)).not.toContainText("private notes");
    // Nothing runs past a phone's edge.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await card(page).scrollIntoViewIfNeeded();
    await shot(page, `recommended-${width}`);

    const combine = card(page).getByRole("button", {
      name: "Combine 6 USDT · Idle notes into 1",
    });
    await expect(combine).toHaveText("Combine 6 → 1");
    await combine.click();
    const review = page.getByRole("dialog", { name: "Review combining" });
    await expect(review).toBeVisible({ timeout: 60_000 });
    // The fee comes from the balance it combines: that's the only one it can merge.
    expect(asked.every((feePosition) => feePosition === USDT_IDLE)).toBe(true);
    await expect(review).toContainText("6 notes → 1");
    await expect(review).toContainText(
      "Combines 6 USDT · Idle notes into 1, in 2 steps.",
    );
    const terms = review.getByRole("complementary", {
      name: "Transaction review",
    });
    await expect(terms).toContainText("Combining terms");
    // Two steps: one merge at the consolidate quote and the final pair at the transfer quote,
    // 0.1 USDT each here, and each step is quoted again as it runs.
    await expect(terms).toContainText(
      /Relay fee\s*About 0\.2 USDT in all, each step quoted again as it runs/,
    );
    await expect(review).toContainText(
      "Each step is a private proof made on this device. Other actions wait until it finishes.",
    );
    await expect(
      review.getByRole("button", { name: "Combine notes" }),
    ).toBeVisible();
    await shot(page, `review-${width}`);
  });

for (const width of [1440, 390])
  test(`a balance's row opens to show each of its notes, largest first, at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 760 ? 844 : 1050 });
    await openTransfers(
      page,
      [
        [USDC_AAVE, "500"],
        [USDC_AAVE, "397.34"],
        ...["15", "40", "3.69", "25", "10", "6"].map(
          (tokens) => [USDT_IDLE, tokens] as [string, string],
        ),
      ],
      /^\$997\.03/,
    );
    const toggle = (name: RegExp) =>
      card(page).getByRole("button", { name, exact: false });
    const usdt = toggle(/^USDT · Idle/);
    const usdc = toggle(/^USDC · Aave/);
    const notes = card(page).getByRole("list", { name: "USDT · Idle notes" });
    // Closed at first, with no arrow: the row itself is the button.
    await expect(usdt).toHaveAttribute("aria-expanded", "false");
    await expect(notes).toBeHidden();
    await expect(
      usdt.locator('[class*="chevron"], [class*="arrow"]'),
    ).toHaveCount(0);
    // A click opens it: each note, largest first.
    await usdt.click();
    await expect(usdt).toHaveAttribute("aria-expanded", "true");
    await expect(notes).toBeVisible();
    await expect(notes.getByRole("listitem")).toHaveText([
      "Note 140 USDT",
      "Note 225 USDT",
      "Note 315 USDT",
      "Note 410 USDT",
      "Note 56 USDT",
      "Note 63.69 USDT",
    ]);
    // The other row stays closed.
    await expect(usdc).toHaveAttribute("aria-expanded", "false");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await card(page).scrollIntoViewIfNeeded();
    await shot(page, `notes-open-${width}`);
    // A second click closes it.
    await usdt.click();
    await expect(usdt).toHaveAttribute("aria-expanded", "false");
    await expect(notes).toBeHidden();
    // Combine does its own thing: the row stays closed.
    await card(page)
      .getByRole("button", { name: "Combine 6 USDT · Idle notes into 1" })
      .click();
    await expect(
      page.getByRole("dialog", { name: "Review combining" }),
    ).toBeVisible({ timeout: 60_000 });
    // On a phone the review covers the page: look once it's closed.
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("dialog", { name: "Review combining" }),
    ).toHaveCount(0);
    await expect(usdt).toHaveAttribute("aria-expanded", "false");
    // The keyboard: Enter and Space open and close it.
    await usdc.focus();
    await page.keyboard.press("Enter");
    await expect(usdc).toHaveAttribute("aria-expanded", "true");
    await expect(
      card(page)
        .getByRole("list", { name: "USDC · Aave notes" })
        .getByRole("listitem"),
    ).toHaveText(["Note 1500 USDC", "Note 2397.34 USDC"]);
    await page.keyboard.press(" ");
    await expect(usdc).toHaveAttribute("aria-expanded", "false");
  });
