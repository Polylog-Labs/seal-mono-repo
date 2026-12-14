/**
 * The batch route in the production app, as the fork specs drive it: a person with an account
 * and a funded wallet, payments marked Batched in the Transfers card's review, the Activity
 * page's waiting list, and the relayer's queue and the pool's batches read from outside the app.
 */
import {
  expect,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { Interface } from "ethers";
import { settlementWaitMs } from "../../../../scripts/tests/support/batch-timeouts.ts";
import { createAccount } from "../../e2e/fixtures/account-setup";
import { chainWallet } from "./chain-wallet";
import { dock, watchProblems } from "./app";
import { config, environment, fundedWallet, rpc } from "./environment";

export const SETTLEMENT_TIMEOUT = settlementWaitMs();
// Deposits, browser proofs and receipt checks run outside the settlement wait.
export const BATCH_TEST_TIMEOUT = SETTLEMENT_TIMEOUT + 25 * 60_000;

export const seal = config.sealPool as {
  pool: string;
  batchSettlement?: string;
};
export const relayer: string = environment.relayerUrl;

/** A new account in its own browser context, its wallet funded with ETH and connected. */
export async function person(browser: Browser) {
  const wallet = await fundedWallet({}, "20");
  const context = await browser.newContext();
  await chainWallet(context, wallet);
  const page = await context.newPage();
  const problems = watchProblems(page);
  await page.goto("/");
  await createAccount(page);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await expect(
    page.getByRole("button", {
      name: new RegExp(`Test wallet · ${wallet.address.slice(0, 6)}`),
    }),
  ).toBeVisible();
  return { wallet, context, page, problems };
}

export const nav = (page: Page, name: string | RegExp) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name, exact: typeof name === "string" })
    .click();
export const balances = (page: Page) =>
  page.getByRole("region", { name: "Asset balances" });
/** The batched actions waiting, above the Activity rows. */
export const waiting = (page: Page) =>
  page.locator("ul.activity-batch-waits > li");
/** A payment to a SEAL address: reclaimable unless the sender picks Direct. */
export const REVIEW = /^Review (direct|reclaimable) payment$/;

/** The card's recipient set to `recipient`: the card keeps the last one, shown with Change. */
export async function recipientOf(card: Locator, recipient: string) {
  const field = card.getByRole("textbox", { name: "To", exact: true });
  const change = card.getByRole("button", { name: "Change recipient" });
  if (!(await field.isVisible()) && (await change.isVisible()))
    await change.click();
  await field.fill(recipient);
}

/** The Send panel on idle ETH, filled for `recipient` as `kind`, then its review opened. */
export async function send(
  page: Page,
  amount: string,
  recipient: string,
  kind: "Direct" | "Reclaimable",
) {
  await nav(page, /^(Shielded transfers|Transfers)$/);
  const card = page.getByRole("region", { name: "Private account actions" });
  await expect(card).toBeVisible();
  const chosen = card.getByRole("button", { name: "Transfer asset" });
  if (!(await chosen.innerText()).includes("ETH")) {
    await chosen.click();
    await page
      .getByRole("option", { name: /^ETH\b/ })
      .first()
      .click();
  }
  const sources = card.getByRole("group", { name: "Send from" });
  if (await sources.isVisible())
    await sources.getByRole("button", { name: /^Idle/ }).click();
  await card.getByRole("textbox", { name: /^Amount/ }).fill(amount);
  await card.getByRole("button", { name: "To an address" }).click();
  await recipientOf(card, recipient);
  await card
    .getByRole("group", { name: "How it arrives" })
    .getByRole("radio", { name: new RegExp(`^${kind}`) })
    .check();
  await card.getByRole("button", { name: "Review transfer" }).click();
}

/** In the open review: Batched, Group (4), and the shortest wait. */
export async function pickGroupBatch(page: Page) {
  const review = dock(page).getByRole("dialog", { name: REVIEW });
  const choice = review.getByRole("group", { name: "When it settles" });
  await expect(choice).toBeVisible({ timeout: 120_000 });
  await expect(choice).toContainText(/settles in about a minute/);
  await choice.getByRole("radio", { name: /^Batched/ }).check();
  const tiers = choice.getByRole("radiogroup", {
    name: "Cheaper if you can wait",
  });
  const group = tiers.locator('[data-tier="4"]');
  // Every tier's fee comes from one batch answer; Group saves a little over sending now.
  await expect(group).toContainText(/saves \d+%/, { timeout: 60_000 });
  await expect(tiers.locator('[data-tier="16"]')).toContainText("Cheapest");
  await group.getByRole("radio").check();
  await choice
    .getByRole("radiogroup", { name: "How long it may wait" })
    .getByRole("radio", { name: "1 h" })
    .check();
  await expect(review).toContainText("Within 1 hour, in a batch");
}

/** Bob's private address, from his Receive tab. */
export async function addressOf(page: Page) {
  await nav(page, /^(Shielded transfers|Transfers)$/);
  await page.getByRole("tab", { name: "Receive", exact: true }).click();
  await page
    .getByRole("button", { name: "My private address", exact: true })
    .click();
  const address = await page
    .getByRole("textbox", { name: "Your private address", exact: true })
    .inputValue();
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  return address;
}

/** The relayer's queue report (`GET /relay/batch`). */
export async function batchQueue(): Promise<{
  enabled: boolean;
  queue: { queued: number };
  inFlight?: { slots: number } | null;
}> {
  return (await fetch(`${relayer}/relay/batch`)).json();
}

const submitted = new Interface([
  "event BatchSubmitted(bytes32 indexed digest, uint256 settled, uint256 skipped)",
]);
/** The pool's batches since `fromBlock`: how many slots each settled and skipped. */
export async function poolBatches(fromBlock: number) {
  const logs = await rpc.getLogs({
    address: seal.pool,
    topics: [submitted.getEvent("BatchSubmitted")!.topicHash],
    fromBlock,
    toBlock: await rpc.getBlockNumber(),
  });
  return logs.map((log) => {
    const { settled, skipped } = submitted.parseLog(log)!.args;
    return {
      settled: Number(settled),
      skipped: Number(skipped),
      transactionHash: log.transactionHash,
    };
  });
}
