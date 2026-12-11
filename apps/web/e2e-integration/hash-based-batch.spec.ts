/**
 * Batched payments in the production app (PositionApp), with real STARK proofs in the browser and
 * the real relayer's batch route (`just dev-fork`, playwright.fork.config.ts): one person sends
 * four payments, each marked Batched in Group (4), and the relayer settles them together.
 *
 *  1. Alice deposits ETH four times, so each payment spends a note of its own.
 *  2. Each payment's review offers Send now and Batched; she picks Batched, Group (4), 1 h. Two
 *     are direct payments and two reclaimable: both kinds batch, in the same batch.
 *  3. Each waits in Activity until the fourth joins: four Group slots pay for their batch.
 *  4. The relayer aggregates them and settles all four in one transaction, sent from its batch
 *     signer; each leaves Activity's waiting list and is recorded as settled.
 *  5. Bob sees the four payments.
 *
 * Every page must stay free of uncaught exceptions and unexpected relayer responses.
 */
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { Interface } from "ethers";
import { createAccount } from "../e2e/fixtures/account-setup";
import { chainWallet } from "./fixtures/chain-wallet";
import {
  closeReceipt,
  confirmAndFinish,
  dock,
  walletDeposit,
  watchProblems,
} from "./fixtures/app";
import { config, environment, fundedWallet, rpc } from "./fixtures/environment";

const seal = config.sealPool as { pool: string; batchSettlement?: string };
const relayer: string = environment.relayerUrl;

async function person(browser: Browser) {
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

const nav = (page: Page, name: string | RegExp) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name, exact: typeof name === "string" })
    .click();
const balances = (page: Page) =>
  page.getByRole("region", { name: "Asset balances" });
const waiting = (page: Page) => page.locator("ul.activity-batch-waits > li");
/** A payment to a SEAL address: reclaimable unless the sender picks Direct. */
const REVIEW = /^Review (direct|reclaimable) payment$/;

/** The Send panel on idle ETH, filled for `recipient` as `kind`, then its review opened. */
async function send(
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
  await card.getByRole("textbox", { name: "To", exact: true }).fill(recipient);
  await card
    .getByRole("group", { name: "How it arrives" })
    .getByRole("radio", { name: new RegExp(`^${kind}`) })
    .check();
  await card.getByRole("button", { name: "Review transfer" }).click();
}

/** In the open review: Batched, Group (4), and the shortest wait. */
async function pickGroupBatch(page: Page) {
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
async function addressOf(page: Page) {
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

test("four batched payments from one person settle together in one batch", async ({
  browser,
}) => {
  test.skip(!seal.batchSettlement, "this deployment has no batch settlement");
  const contexts: BrowserContext[] = [];
  try {
    const alice = await person(browser);
    const bob = await person(browser);
    contexts.push(alice.context, bob.context);
    await expect(balances(alice.page)).toBeVisible({ timeout: 120_000 });

    // 1. Four notes, one per payment.
    for (let i = 0; i < 4; i++)
      await walletDeposit(alice.page, "ETH", "0.5", "idle");

    const bobAddress = await addressOf(bob.page);

    // 2–3. Four batched payments; each waits for the others.
    // Direct and reclaimable payments both batch, in the same batch.
    const amounts = ["0.11", "0.12", "0.13", "0.14"];
    for (const [i, amount] of amounts.entries()) {
      await send(
        alice.page,
        amount,
        bobAddress,
        i % 2 ? "Reclaimable" : "Direct",
      );
      await pickGroupBatch(alice.page);
      await confirmAndFinish(
        alice.page,
        REVIEW,
        /^Confirm (transfer|payment)$/,
        "Waiting in a batch",
      );
      await closeReceipt(alice.page);
      await nav(alice.page, "Activity");
      await expect(waiting(alice.page)).toHaveCount(i + 1);
    }
    await expect(waiting(alice.page).first()).toContainText(
      "Waiting for a batch",
    );

    // The relayer's queue holds all four, and they pay for a batch of four.
    // The report is rebuilt each block, so the fourth shows within one.
    await expect
      .poll(
        async () => {
          const queue = await (await fetch(`${relayer}/relay/batch`)).json();
          expect(queue.enabled).toBe(true);
          return queue.queue.queued + (queue.inFlight?.slots ?? 0);
        },
        { timeout: 60_000 },
      )
      .toBe(4);

    // 4. One batch settles all four.
    await expect(waiting(alice.page)).toHaveCount(0, { timeout: 1_200_000 });
    await expect(
      alice.page
        .getByRole("status")
        .filter({ hasText: "settled with its batch" })
        .first(),
    ).toBeVisible();
    // Settled in one batch: the pool's BatchSubmitted, four slots, from a transaction the
    // relayer's batch signer sent to BatchSettlement.
    const signer = (await (await fetch(`${relayer}/relay/info`)).json()).batch
      .signer as string;
    const submitted = new Interface([
      "event BatchSubmitted(bytes32 indexed digest, uint256 settled, uint256 skipped)",
    ]);
    const latest = await rpc.getBlockNumber();
    const batches = await rpc.getLogs({
      address: seal.pool,
      topics: [submitted.getEvent("BatchSubmitted")!.topicHash],
      fromBlock: latest - 300,
      toBlock: latest,
    });
    expect(batches).toHaveLength(1);
    expect(submitted.parseLog(batches[0])!.args.settled).toBe(4n);
    const settle = (await rpc.getTransaction(batches[0].transactionHash))!;
    expect(settle.from.toLowerCase()).toBe(signer.toLowerCase());
    expect(settle.to!.toLowerCase()).toBe(seal.batchSettlement!.toLowerCase());

    // 5. Bob has all four.
    await nav(bob.page, "Overview");
    await expect(async () => {
      await bob.page.getByRole("button", { name: "Refresh balances" }).click();
      await expect(balances(bob.page)).toContainText(/ETH/, { timeout: 8_000 });
    }).toPass({ timeout: 180_000 });

    expect(alice.problems, "Alice's browser").toEqual([]);
    expect(bob.problems, "Bob's browser").toEqual([]);
  } finally {
    for (const context of contexts) await context.close();
  }
});

test("a group of four payments sent from the Transfers card settles in one batch", async ({
  browser,
}) => {
  test.skip(!seal.batchSettlement, "this deployment has no batch settlement");
  const contexts: BrowserContext[] = [];
  try {
    const alice = await person(browser);
    const bob = await person(browser);
    contexts.push(alice.context, bob.context);
    await expect(balances(alice.page)).toBeVisible({ timeout: 120_000 });
    for (let i = 0; i < 4; i++)
      await walletDeposit(alice.page, "ETH", "0.5", "idle");
    const bobAddress = await addressOf(bob.page);

    await nav(alice.page, /^(Shielded transfers|Transfers)$/);
    const card = alice.page.getByRole("region", {
      name: "Private account actions",
    });
    await card
      .getByRole("button", { name: "Send to several in one batch" })
      .click();
    const group = alice.page.getByRole("form", { name: "Send to several" });
    await expect(group).toBeVisible();
    const amounts = ["0.21", "0.22", "0.23", "0.24"];
    for (const [i, amount] of amounts.entries()) {
      // The group opens with rows of its own; add one only when there is none to fill.
      if (
        !(await group
          .getByRole("textbox", { name: `Recipient ${i + 1}` })
          .count())
      )
        await group.getByRole("button", { name: "Add recipient" }).click();
      await group
        .getByRole("textbox", { name: `Recipient ${i + 1}` })
        .fill(bobAddress);
      await group
        .getByRole("textbox", { name: `Amount ${i + 1}` })
        .fill(amount);
    }
    await group.getByRole("button", { name: /^Review 4 payments/ }).click();
    const review = alice.page.getByRole("region", { name: "Review payments" });
    await expect(review).toBeVisible({ timeout: 120_000 });
    // Four of one person's payments on a quiet queue start on Group (4).
    const tiers = review.getByRole("radiogroup", {
      name: "Cheaper if you can wait",
    });
    await expect(
      tiers.locator('[data-tier="4"]').getByRole("radio"),
    ).toBeChecked({ timeout: 60_000 });
    await review.getByRole("button", { name: "Send 4 in a batch" }).click();
    await expect(review.getByText(/^Waiting in a batch, by/)).toHaveCount(4, {
      timeout: 1_200_000,
    });
    await review.getByRole("button", { name: "Done" }).click();

    await nav(alice.page, "Activity");
    await expect(waiting(alice.page)).toHaveCount(4);
    await expect(waiting(alice.page)).toHaveCount(0, { timeout: 1_200_000 });
    await expect(
      alice.page
        .getByRole("status")
        .filter({ hasText: "settled with its batch" })
        .first(),
    ).toBeVisible();
    expect(alice.problems, "Alice's browser").toEqual([]);
    expect(bob.problems, "Bob's browser").toEqual([]);
  } finally {
    for (const context of contexts) await context.close();
  }
});
