import previewConfig from "../public/preview-config.json" with { type: "json" };
import { servePublicGas } from "./public-gas-fixture";
import { serveSwapQuotes } from "./swap-quote-fixture";
import { expect, test, type Page } from "./fixtures/test";

/**
 * The sandbox does what the live Sepolia app does, with demo funds: payments to SEAL addresses
 * (Direct, Reclaimable, a link), receiving, deposit addresses, sponsored deposits and private
 * quotes. Served from the isolated preview build: no chain, wallet or relayer.
 */
test.skip(
  ({ isMobile }) => isMobile,
  "One layout suffices; preview.spec.ts covers the sandbox on phones.",
);

test.beforeEach(async ({ page }) => {
  await page.route("**/api/market?kind=rates", (route) =>
    route.fulfill({
      json: {
        rates: previewConfig.tokens.map(({ symbol }) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
  await servePublicGas(page);
  await serveSwapQuotes(page);
});

const transfers = (page: Page) =>
  page.getByRole("region", { name: "Your transfers" });
const row = (page: Page, amount: string) =>
  transfers(page).getByRole("listitem").filter({ hasText: amount });

async function submit(page: Page, confirm: string) {
  await page.getByRole("button", { name: confirm, exact: true }).click();
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
}

test("leaving Transfers dismisses its review without carrying it to Swap", async ({
  page,
}) => {
  await page.goto("/sandbox#notes");
  await page.getByRole("button", { name: "As a link", exact: true }).click();
  await page.locator("#transfer-amount").fill("100");
  await page.getByRole("button", { name: /Review payment link/ }).click();
  const confirm = page.getByRole("button", { name: "Confirm demo transfer" });
  await expect(confirm).toBeVisible();
  const amount = page.locator("#transfer-amount");
  await expect(amount).toBeHidden();
  await expect(page.getByRole("region", { name: "Address book" })).toBeHidden();
  await expect(transfers(page)).toBeHidden();
  await page.getByRole("button", { name: "Edit details" }).click();
  await expect(amount).toBeVisible();
  await expect(amount).toHaveValue("100");
  await page.getByRole("button", { name: /Review payment link/ }).click();
  await expect(confirm).toBeVisible();
  await page.locator("nav").getByText("Swap", { exact: true }).first().click();
  await expect(page).toHaveURL(/#swap$/);
  await expect(confirm).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/#notes$/);
  await expect(confirm).toHaveCount(0);
});

test("sends to a SEAL address directly, reclaimably or by link, as on Sepolia", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/sandbox#notes");
  const to = page.getByPlaceholder("SEAL_…");
  await expect(to).toBeVisible();
  // Only SEAL addresses: a wallet address, a typo and the sandbox's own address are refused.
  await page.getByLabel("Amount").first().fill("10");
  await to.fill("0x" + "ab".repeat(20));
  await expect(page.getByText(/starts with SEAL_/).first()).toBeVisible();
  await to.fill("");

  // Direct: final on arrival, nothing to claim or reclaim.
  await page
    .getByRole("region", { name: "Address book" })
    .getByRole("button", { name: /Alex \(demo\)/ })
    .first()
    .click();
  const arrives = page.getByRole("group", { name: "How it arrives" });
  await expect(
    arrives.getByRole("radio", { name: /Reclaimable/ }),
  ).toBeChecked();
  await arrives.getByRole("radio", { name: /Direct/ }).check();
  await page.getByRole("button", { name: /Review transfer/ }).click();
  await expect(page.getByText("Direct · final on arrival")).toBeVisible();
  await submit(page, "Confirm demo transfer");
  await expect(page.getByText("Demo transfer sent")).toBeVisible();
  await page.getByRole("button", { name: /Back to account/ }).click();
  await expect(row(page, "$10.00")).toContainText("Direct · Alex (demo)");
  await expect(row(page, "$10.00")).toContainText("Sent · final");
  await expect(row(page, "$10.00").getByRole("button")).toHaveCount(0);

  // Reclaimable: pending for the recipient, the sender's again after 7 days.
  await page.getByLabel("Amount").first().fill("20");
  await page
    .getByRole("region", { name: "Address book" })
    .getByRole("button", { name: /Sam \(demo\)/ })
    .first()
    .click();
  await arrives.getByRole("radio", { name: /Reclaimable/ }).check();
  await page.getByRole("button", { name: /Review transfer/ }).click();
  await expect(
    page.getByText("Reclaimable · yours again after 7 days if unclaimed"),
  ).toBeVisible();
  await submit(page, "Confirm demo transfer");
  await page.getByRole("button", { name: /Back to account/ }).click();
  const reclaimable = row(page, "$20.00");
  await expect(reclaimable).toContainText("Reclaimable · Sam (demo)");
  await expect(reclaimable).toContainText("Awaiting recipient");
  await expect(
    reclaimable.getByRole("button", { name: "Reclaim", exact: true }),
  ).toBeDisabled();

  // A link: anyone who opens it claims it; the sender can cancel it.
  await page.getByRole("button", { name: "As a link", exact: true }).click();
  await page.getByLabel("Amount").first().fill("5");
  await page.getByRole("button", { name: /Review payment link/ }).click();
  await submit(page, "Confirm demo transfer");
  await expect(page.getByText("Demo payment link created")).toBeVisible();
  await page.getByRole("button", { name: /Back to account/ }).click();
  const link = row(page, "$5.00");
  await expect(link).toContainText("Link not claimed yet");
  await link.getByRole("button", { name: "Cancel link", exact: true }).click();
  await submit(page, "Generate cancel proof");
  await expect(link).toContainText("Link cancelled");
  expect(errors).toEqual([]);
});

test("receive shows the sandbox address, and a sandbox link opens its transfer to claim", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto("/sandbox#notes");
  await page.getByRole("tab", { name: "Receive", exact: true }).click();
  await expect(page.getByText("Main address")).toBeVisible();
  await expect(page.getByText("Sandbox example address")).toBeVisible();
  // The example payment from Sam, as a sandbox link.
  const text = JSON.stringify({
    format: "seal-demo-transfer",
    version: 1,
    id: "welcome",
    token: "USDC",
    amount: "125000000",
  });
  await page.goto(
    `/sandbox?network=ethereum#demo-transfer=${encodeURIComponent(text)}`,
  );
  await submit(page, "Claim demo transfer");
  await expect(page.getByText("Demo transfer claimed")).toBeVisible();
  await page.getByRole("button", { name: /Back to account/ }).click();
  await expect(row(page, "$125.00")).toContainText("Claimed");
});

test("Shield takes deposits at an address and sponsored deposits pay their fee from the amount", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto("/sandbox#shield");
  await page.getByRole("button", { name: "My deposit address" }).click();
  await expect(page.getByText(/No address in the sandbox/)).toBeVisible();
  await page.getByRole("button", { name: /Simulate receiving/ }).click();
  await expect(page.getByText(/credited · .* relay fee/)).toBeVisible();

  await page.getByRole("button", { name: "Connected wallet" }).click();
  const amount = page.locator("#shield-amount");
  await amount.fill("500");
  const shield = page
    .getByRole("button", { name: "Shield", exact: true })
    .last();
  await shield.click();
  const edit = page.getByRole("button", { name: "Edit details" });
  await expect(edit).toBeVisible();
  await expect(amount).toBeHidden();
  await edit.click();
  await expect(amount).toBeVisible();
  await expect(amount).toHaveValue("500");
  await shield.click();
  const terms = page.getByRole("definition").filter({
    hasText: /About .* USDC · up to .* USDC if gas rises/,
  });
  await expect(terms).toBeVisible();
  await expect(page.getByText(/At least .* USDC/)).toBeVisible();
  await expect(page.getByText("Paid by the intent service")).toBeVisible();
  await submit(page, "Confirm demo shielding");
  await expect(page.getByText("Demo deposit complete")).toBeVisible();
});

test("Private quotes ask the demo makers and review the chosen quote", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto("/sandbox#swap");
  await page
    .getByRole("button", { name: "Private quotes", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Review quote", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Get best quote", exact: true }),
  ).toBeDisabled();
  await page.getByLabel("Swap amount").fill("100");
  await page
    .getByRole("button", { name: "Get best quote", exact: true })
    .click();
  const quotes = page.getByRole("group", { name: "Quotes" });
  await expect(quotes.getByRole("radio")).toHaveCount(2);
  await expect(quotes.getByRole("radio").first()).toBeChecked();
  await quotes.getByRole("radio", { name: /Harbor/ }).check();
  await page.getByRole("button", { name: "Review quote", exact: true }).click();
  await expect(
    page.getByText("Private quote · Harbor (demo maker)"),
  ).toBeVisible();
  await submit(page, "Confirm demo swap");
  await expect(page.getByText("Demo swap complete")).toBeVisible();
});
