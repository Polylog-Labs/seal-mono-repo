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
import { expect, test, type BrowserContext } from "@playwright/test";
import {
  closeReceipt,
  confirmAndFinish,
  refreshUntil,
  walletDeposit,
} from "./fixtures/app";
import {
  addressOf,
  balances,
  nav,
  person,
  pickGroupBatch,
  poolBatches,
  REVIEW,
  relayer,
  seal,
  send,
  waiting,
} from "./fixtures/batch";
import { rpc } from "./fixtures/environment";

// Four deposits and four browser proofs precede the wait for an aggregate proof.
// The suite's 15-minute timeout would cut short the 20-minute settlement check.
test.setTimeout(2_700_000);

async function expectFourSettled(from: number) {
  const signer = (await (await fetch(`${relayer}/relay/info`)).json()).batch
    .signer as string;
  const batches = await poolBatches(from);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toMatchObject({ settled: 4, skipped: 0 });
  const settle = (await rpc.getTransaction(batches[0].transactionHash))!;
  expect(settle.from.toLowerCase()).toBe(signer.toLowerCase());
  expect(settle.to!.toLowerCase()).toBe(seal.batchSettlement!.toLowerCase());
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
    const from = await rpc.getBlockNumber();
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
    await expectFourSettled(from);

    // 5. Bob has all four.
    await refreshUntil(bob.page, /ETH/);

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
    const from = await rpc.getBlockNumber();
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
    await expectFourSettled(from);
    // Bob started empty. The four direct payments sum to 0.9 ETH.
    const received = await refreshUntil(bob.page, /0\.90* ETH/);
    await expect(
      received
        .getByTestId("asset-ETH")
        .locator("td.asset-table-number")
        .first(),
    ).toHaveText(/^0\.90* ETH$/);
    expect(alice.problems, "Alice's browser").toEqual([]);
    expect(bob.problems, "Bob's browser").toEqual([]);
  } finally {
    for (const context of contexts) await context.close();
  }
});
