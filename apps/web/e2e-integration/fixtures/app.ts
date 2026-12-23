import { createHash } from "node:crypto";
import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  createAccount,
  openOverviewDeposit,
} from "../../e2e/fixtures/account-setup";
import { chainWallet } from "./chain-wallet";
import { environment, fundedWallet, positions } from "./environment";

/** The side dock the app opens every action in (no modals). The swap ticket has its own
 * "Details" region, so the dock is found by its element. */
export const dock = (page: Page) => page.locator("aside.side-dock");

/**
 * Browser problems worth failing on: uncaught page errors, and relayer answers outside the ones a
 * healthy flow sees (a missing backup slot is a 404 on a new account, as is a deposit address the
 * relayer has not been told of yet, a write first gets a 428 work challenge, and a private
 * cancellation sent before the order has been listed five minutes gets a 409, after which the app
 * schedules it). A transfer envelope may get a 409 before mining. Its exact batch must then
 * receive a successful acknowledgement to clear that failure.
 */
export function watchProblems(page: Page) {
  const problems: string[] = [];
  page.on("pageerror", (error) =>
    problems.push(`page error: ${error.message}`),
  );
  page.on("response", (response) => {
    const url = response.url();
    if (!url.startsWith(environment.relayerUrl)) return;
    const path = new URL(url).pathname;
    const status = response.status();
    if (
      path === "/archive/batch" &&
      response.request().method() === "POST" &&
      (status === 200 || status === 409)
    ) {
      const digest = createHash("sha256")
        .update(response.request().postDataBuffer()!)
        .digest("hex");
      const message = `Unconfirmed transfer archive batch ${digest}`;
      const index = problems.indexOf(message);
      if (status === 409 && index < 0) problems.push(message);
      if (status === 200 && index >= 0) problems.splice(index, 1);
      return;
    }
    if (status < 400) return;
    if (
      (response.status() === 404 && path.startsWith("/archive/backup/")) ||
      // RFQ legs can commit a cover memo without publishing it. Their owner recovers
      // the received note from the precommitment and the settlement event.
      (response.status() === 404 &&
        response.request().method() === "GET" &&
        /^\/memos\/0x[0-9a-f]{64}$/i.test(path)) ||
      (response.status() === 404 &&
        response.request().method() === "GET" &&
        path.startsWith("/relay/deposit-addresses/")) ||
      (status === 428 && response.request().method() === "POST") ||
      // The first PUT of a memo can receive the same work challenge as a POST.
      (status === 428 &&
        response.request().method() === "PUT" &&
        /^\/memos\/0x[0-9a-f]{64}$/i.test(path)) ||
      (response.status() === 409 && path === "/relay/intents/cancel") ||
      response.status() === 429
    )
      return;
    problems.push(
      `relayer ${response.status()} ${response.request().method()} ${path}`,
    );
  });
  return problems;
}

/**
 * A new private account in the UI and a connected browser wallet holding `tokens` and `eth`:
 * the start of every flow. The wallet is real (see `chainWallet`).
 */
export async function openFundedAccount(
  page: Page,
  context: BrowserContext,
  funds: { tokens?: Record<string, string>; eth?: string } = {},
) {
  const wallet = await fundedWallet(funds.tokens ?? {}, funds.eth ?? "0");
  const chain = await chainWallet(context, wallet);
  const problems = watchProblems(page);
  await page.goto("/");
  const { file: recoveryFile } = await createAccount(page);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await expect(
    page.getByRole("button", {
      name: new RegExp(`Test wallet · ${wallet.address.slice(0, 6)}`),
    }),
  ).toBeVisible();
  return { wallet, chain, problems, recoveryFile };
}

/** The Deposit panel, with `symbol` chosen. */
export async function openDeposit(page: Page, symbol: string) {
  const panel = await openOverviewDeposit(page);
  const chosen = panel.getByRole("button", { name: "Select asset" });
  if ((await chosen.innerText()).trim() !== symbol) {
    await chosen.click();
    await page
      .getByRole("option", { name: new RegExp(`^${symbol}\\b`) })
      .first()
      .click();
  }
  await expect(chosen).toHaveText(symbol);
  return panel;
}

/** The private balance row for `symbol` on the Overview, once synced. */
export async function overviewBalance(page: Page, symbol: string) {
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Overview", exact: true })
    .click();
  const balances = page.getByRole("region", { name: "Asset balances" });
  await expect(balances).toContainText(symbol, { timeout: 120_000 });
  return balances;
}

/**
 * The Overview's "Refresh balances", pressed as a person would, until the balances show `text`.
 * The app has no background sync: what others did (a fill, a payment) shows after a refresh.
 */
export async function refreshUntil(page: Page, text: string | RegExp) {
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Overview", exact: true })
    .click();
  const balances = page.getByRole("region", { name: "Asset balances" });
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh balances" }).click();
    await expect(balances).toContainText(text, { timeout: 8_000 });
  }).toPass({ timeout: 180_000 });
  return balances;
}

/**
 * Waits for `review` to open, or fails with the app's own words when the review is refused (the
 * dock's "Request status" panel, as when a quote is rejected).
 */
export async function reviewOrRefusal(page: Page, review: Locator) {
  const refusal = dock(page).getByRole("dialog", { name: "Request status" });
  const end = Date.now() + 120_000;
  while (!(await review.isVisible())) {
    if (await refusal.isVisible())
      throw new Error(
        `The app refused the review: ${(await refusal.innerText()).replace(/\s+/g, " ").slice(0, 400)}`,
      );
    if (Date.now() > end)
      throw new Error(
        `The review never opened; the dock says: ${(await dock(page).allInnerTexts()).join(" ").replace(/\s+/g, " ").slice(0, 400)}`,
      );
    await page.waitForTimeout(250);
  }
}

/** Complete the acknowledgements and submit the review. The caller checks the outcome. */
export async function confirmReview(
  page: Page,
  title: string | RegExp,
  confirm: string | RegExp,
) {
  const review = dock(page).getByRole("dialog", { name: title });
  await reviewOrRefusal(page, review);
  // The acknowledgements a review asks for ("I checked the whole address…", "I understand what
  // this can link"), ticked as a person does after reading. One can appear once the review's
  // quote arrives, so they are ticked until the confirm button is enabled.
  const inReview = review.getByRole("button", { name: confirm });
  const button = (await inReview.count())
    ? inReview
    : // On the Swap page, the ticket's main button beside the review.
      page.getByRole("button", { name: confirm }).first();
  const acknowledgements = review.getByRole("checkbox", { name: /^I / });
  await expect(async () => {
    for (const box of await acknowledgements.all())
      if (!(await box.isChecked())) await box.check();
    await expect(button).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await button.click();
}

/**
 * Confirms the open review `title` with `confirm`, presses the submit step a proved action shows
 * once its proof is ready, and waits for `complete`. An error the app shows fails the test with
 * the app's own words, so a broken flow reports what the user would read.
 */
export async function confirmAndFinish(
  page: Page,
  title: string | RegExp,
  confirm: string | RegExp,
  complete: string | RegExp,
  timeout = 600_000,
  completion?: Locator,
) {
  await confirmReview(page, title, confirm);
  const submit = page.getByRole("button", {
    name: /^(Submit intent for execution|Publish order|Submit with wallet)$/,
  });
  const done = completion ?? dock(page).getByText(complete).first();
  // A finished action's receipt; some close by themselves after a moment.
  const receipt = page.locator(".transaction-complete");
  const refusal = dock(page).getByRole("dialog", { name: "Request status" });
  const end = Date.now() + timeout;
  let idle = 0;
  for (;;) {
    if ((await done.isVisible()) || (await receipt.first().isVisible())) return;
    if (await submit.first().isVisible()) {
      await submit
        .first()
        .click()
        .catch(() => undefined);
      continue;
    }
    if (await refusal.isVisible())
      throw new Error(
        `The app reported: ${(await refusal.innerText()).replace(/\s+/g, " ").slice(0, 400)}`,
      );
    const alerts = (await page.getByRole("alert").allInnerTexts())
      .map((text) => text.trim())
      .filter(Boolean);
    if (
      alerts.some((text) =>
        /fail|error|invalid|refused|rejected|could not|can.t|cannot|unavailable|exceeds/i.test(
          text,
        ),
      )
    )
      throw new Error(`The app reported: ${alerts.join(" | ")}`);
    // The dock closed with nothing left to show: the action finished and its receipt closed
    // itself before it was seen. The caller checks the chain either way.
    idle = (await dock(page).getByRole("dialog").count()) === 0 ? idle + 1 : 0;
    if (idle >= 6) return;
    if (Date.now() > end)
      throw new Error(
        `Timed out waiting for "${complete}"; the dock says: ${(await dock(page).allInnerTexts()).join(" ").replace(/\s+/g, " ").slice(0, 600)}`,
      );
    await page.waitForTimeout(500);
  }
}

/** Leaves a finished action's receipt, as "Back to account" does, when one is still shown. */
export async function closeReceipt(page: Page) {
  const back = dock(page).getByRole("button", { name: "Back to account" });
  const receipt = page.locator(".transaction-complete");
  await expect(async () => {
    // The app can dismiss the receipt between the visibility check and the click.
    if (await back.isVisible()) await back.click({ timeout: 2_000 });
    await expect(receipt).toHaveCount(0, { timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/**
 * How the Overview's table shows a balance of `symbol`: dollars for stablecoins, cut down to the
 * cent as the app shows every balance (`formatAssetUnits`: never more than the account holds).
 */
export function shownBalance(symbol: string, value: bigint, decimals: number) {
  if (["USDC", "USDT", "DAI"].includes(symbol)) {
    const cents = (value * 100n) / 10n ** BigInt(decimals);
    return `$${(Number(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  const amount = Number(value) / 10 ** decimals;
  return `${amount.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${symbol}`;
}

/**
 * Funds the private account the quick way, through the same UI: a deposit from the connected
 * wallet (approve and deposit), into `mode`. Needs the wallet to hold `amount` and some ETH.
 */
export async function walletDeposit(
  page: Page,
  symbol: string,
  amount: string,
  mode?: "idle" | "aave",
) {
  const panel = await openDeposit(page, symbol);
  const walletMethod = panel.getByRole("radio", { name: /^Wallet\b/ });
  if (await walletMethod.count()) await walletMethod.check();
  const listed = positions.filter((p) => p.symbol === symbol);
  if (!listed.length || (mode && !listed.some((p) => p.mode === mode)))
    throw new Error(`No listed ${mode ?? ""} position for ${symbol}`);
  const selectIdle = listed.length > 1 && (mode ?? "idle") === "idle";
  const advanced = panel.getByRole("button", { name: "Advanced" });
  if (selectIdle && (await advanced.isVisible())) await advanced.click();
  if (selectIdle)
    await panel
      .getByRole("group", { name: /Shield into/ })
      .getByRole("button", { name: "Idle" })
      .click();
  await panel.getByRole("textbox", { name: "Amount to shield" }).fill(amount);
  await panel.getByRole("button", { name: "Review shielding" }).click();
  await confirmAndFinish(
    page,
    "Review shielding",
    "Confirm shielding",
    "Shielding complete",
    180_000,
  );
  await closeReceipt(page);
}
