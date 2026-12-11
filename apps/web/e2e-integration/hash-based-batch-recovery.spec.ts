/**
 * Batched payments that the relayer stops reporting on, in the production app (PositionApp) with
 * real STARK proofs in the browser, the real relayer and the real pool (`just dev-fork`,
 * playwright.fork.config.ts). Some of a person's batched payments settle and some don't, and the
 * relayer never says which: once it has said each slot is queued, its slot status
 * (`GET /relay/status/{id}`) stops answering, or answers that it no longer knows the slot. The app recovers from chain data alone, with no
 * action by the person:
 *
 *  - a payment whose outputs are in the pool and whose notes are spent shows as settled;
 *  - one whose deadline passed with its notes unspent shows as not settled, and its funds are
 *    free again;
 *  - all along, the Overview's balance counts neither what a pending payment spends nor less than
 *    its change, and shows what it spends beyond its change as pending.
 *
 * Only one batch of four forms at a time, so which payments settle is decided by when they are
 * sent: those queued before a batch of four starts settle in it; those sent while it is under way
 * wait for three more Group slots that never come, until the fork's clock passes their deadline.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  closeReceipt,
  confirmAndFinish,
  dock,
  walletDeposit,
} from "./fixtures/app";
import {
  addressOf,
  balances,
  batchQueue,
  nav,
  person,
  pickGroupBatch,
  poolBatches,
  recipientOf,
  REVIEW,
  relayer,
  seal,
  send,
  waiting,
} from "./fixtures/batch";
import { rpc } from "./fixtures/environment";

// Five to eight browser proofs, a deposit for each, and an aggregated proof.
test.setTimeout(2_700_000);

/** One display step of an ETH amount on the Overview (it is cut down, never rounded up). */
const STEP = 0.0001;
const amount = (text: string) => Number(text.replace(/[^\d.]/g, ""));

/**
 * The Overview's ETH row: the balance it counts, and what actions in flight spend beyond their
 * change, shown under it as pending (0 when nothing is).
 */
async function eth(page: Page) {
  const row = balances(page).getByTestId("asset-ETH");
  const cell = row.locator("td.asset-table-number").first();
  const balance = await cell.evaluate(
    (element) => element.firstChild?.textContent ?? "",
  );
  const pending = row.locator(".asset-pending");
  return {
    balance: amount(balance),
    pending: (await pending.count()) ? amount(await pending.innerText()) : 0,
  };
}

/** Polls the Overview's ETH row until `accept` holds. */
async function ethUntil(
  page: Page,
  accept: (figures: { balance: number; pending: number }) => boolean,
  timeout = 240_000,
) {
  let last = { balance: NaN, pending: NaN };
  await expect
    .poll(
      async () => {
        last = await eth(page);
        return accept(last);
      },
      { timeout, intervals: [1_000] },
    )
    .toBe(true);
  return last;
}

/** A batched Group payment of ETH to `to`, confirmed and queued. */
async function batched(
  page: Page,
  value: string,
  to: string,
  kind: "Direct" | "Reclaimable" = "Direct",
) {
  await send(page, value, to, kind);
  await pickGroupBatch(page);
  await confirmAndFinish(
    page,
    REVIEW,
    /^Confirm (transfer|payment)$/,
    "Waiting in a batch",
  );
  await closeReceipt(page);
}

/**
 * The relayer tells the page each slot's state once it has queued it (`GET /relay/status/{id}`),
 * then nothing more of it: it stops answering (`down`: 503), or it lost its records and no
 * longer knows the slot (`forgot`: `unknown`, as a relayer whose state was wiped says). Returns
 * the statuses it told, by URL.
 */
async function toldOnce(page: Page, then: "down" | "forgot") {
  const told = new Set<string>();
  page.on("response", (response) => {
    if (
      !response.url().startsWith(`${relayer}/relay/status/`) ||
      response.status() !== 200
    )
      return;
    void response
      .json()
      .then((status: { state?: string }) => {
        if (status.state && status.state !== "unknown")
          told.add(response.url());
      })
      .catch(() => undefined);
  });
  await page.context().route(`${relayer}/relay/status/**`, (route) =>
    !told.has(route.request().url())
      ? route.continue()
      : then === "down"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Service unavailable" }),
          })
        : route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ state: "unknown" }),
          }),
  );
  return told;
}

/** `a` and `b` agree to within `steps` display steps. */
const near = (a: number, b: number, steps = 2) =>
  Math.abs(a - b) <= steps * STEP + 1e-9;

/** Until the relayer has started a batch of `slots`: it aggregates, then settles them. */
async function batchUnderWay(slots: number) {
  await expect
    .poll(async () => (await batchQueue()).inFlight?.slots ?? 0, {
      timeout: 180_000,
    })
    .toBe(slots);
}

/**
 * Runs `observe` with the fork's clock past every deadline of a 1 h slot quoted in the last hour,
 * then puts the clock back: the relayer quotes and releases slots on its own clock, which doesn't
 * move, so the specs after this one need the chain's to agree with it again.
 */
async function pastDeadlines(observe: () => Promise<void>) {
  const snapshot = await rpc.send("evm_snapshot", []);
  try {
    await rpc.send("evm_increaseTime", [2 * 3600]);
    await rpc.send("evm_mine", []);
    await observe();
  } finally {
    expect(await rpc.send("evm_revert", [snapshot])).toBe(true);
  }
}

/**
 * With the clock put back, a slot that expired is live again at the relayer, and its notes are
 * unspent: a later batch could still take it. The person spends the funds that came back on the
 * direct route (`amount` needs every such note), so none is left for the relayer, and its queue
 * empties.
 */
async function spendWhatCameBack(page: Page, amount: string, to: string) {
  await page.context().unroute(`${relayer}/relay/status/**`);
  // The relayer prices on the newest block it has seen, which the clock's jump made one from
  // the future, and refreshes on a block numbered past it: putting the clock back rewound the
  // numbers too, so blocks past every one the jump made let it price again, as a real chain's
  // next block would.
  for (let i = 0; i < 12; i++) await rpc.send("evm_mine", []);
  await sendDirect(page, amount, to);
  await queueEmpty();
}

/** The relayer drops the slots whose deadline passed: nothing of these tests stays queued. */
async function queueEmpty() {
  await expect
    .poll(
      async () => {
        const report = await batchQueue();
        return report.queue.queued + (report.inFlight?.slots ?? 0);
      },
      { timeout: 120_000 },
    )
    .toBe(0);
}

/**
 * What a test that stopped early left in the relayer's queue, ended: each of `page`'s payments
 * still waiting is sent now, so the relayer skips its slot. The tests after it send Group slots
 * that no one else's may join, so each starts on an empty queue. A test that ran to its end left
 * it empty already (`queueEmpty`): nothing is done. A cleanup that fails is noted on the test,
 * whose own error is the one reported.
 */
async function leaveQueueEmpty(page: Page) {
  try {
    const report = await batchQueue();
    if (report.queue.queued + (report.inFlight?.slots ?? 0) === 0) return;
    await page.context().unroute(`${relayer}/relay/status/**`);
    // The relayer prices again once a block is past any the fork's clock jump made.
    for (let i = 0; i < 12; i++) await rpc.send("evm_mine", []);
    await nav(page, "Activity");
    const sendNow = waiting(page).getByRole("button", { name: /^Send now/ });
    for (let left = await sendNow.count(); left > 0; left--)
      await sendWaitingNow(page, sendNow.first());
    await queueEmpty();
  } catch (error) {
    test.info().annotations.push({
      type: "cleanup",
      description: `The relayer's queue was left with slots: ${String(error)}`,
    });
  }
}

/** Problems a page saw, but the slot status this test makes the relayer refuse on purpose. */
const unexpected = (problems: string[]) =>
  problems.filter((problem) => !/ GET \/relay\/status\//.test(problem));

test("of two batched payments, the one that settled shows settled and the other's funds come back, from chain data alone", async ({
  browser,
}) => {
  test.skip(!seal.batchSettlement, "this deployment has no batch settlement");
  const alice = await person(browser);
  const bob = await person(browser);
  const carol = await person(browser);
  try {
    await expect(balances(alice.page)).toBeVisible({ timeout: 120_000 });
    // Alice holds two notes of 0.5 ETH, one for each payment; Carol three, for the batch that
    // settles Alice's first payment with three of hers.
    for (let i = 0; i < 2; i++)
      await walletDeposit(alice.page, "ETH", "0.5", "idle");
    for (let i = 0; i < 3; i++)
      await walletDeposit(carol.page, "ETH", "0.5", "idle");
    const bobAddress = await addressOf(bob.page);
    const from = await rpc.getBlockNumber();
    // The relayer tells Alice each slot's state once it queued it, and then nothing.
    const answered = await toldOnce(alice.page, "down");

    await nav(alice.page, "Overview");
    const start = await ethUntil(
      alice.page,
      (f) => f.balance >= 1 - STEP && f.pending === 0,
    );

    // The first payment waits in the relayer's queue. The Overview counts its change, not the
    // note it spends, and shows what it spends beyond the change (the payment and its fee) as
    // pending.
    await batched(alice.page, "0.11", bobAddress);
    await nav(alice.page, "Overview");
    await expect(waiting(alice.page)).toHaveCount(1);
    await expect(waiting(alice.page)).toContainText("Waiting for a batch");
    const first = await ethUntil(alice.page, (f) => f.pending > 0);
    expect(first.pending).toBeGreaterThanOrEqual(0.11);
    expect(first.pending).toBeLessThan(0.12);
    expect(near(first.balance + first.pending, start.balance)).toBe(true);
    await expect(
      balances(alice.page).getByTestId("asset-ETH").locator(".asset-pending"),
    ).toHaveText(/ ETH pending$/);
    await expect.poll(() => answered.size, { timeout: 60_000 }).toBe(1);

    // Carol's three Group payments fill the batch: the relayer starts it with Alice's first.
    for (const value of ["0.21", "0.22", "0.23"])
      await batched(carol.page, value, bobAddress);
    await batchUnderWay(4);

    // Alice's second payment is queued while that batch is under way, so it waits for the next
    // one, which three more Group slots would fill. None come.
    await batched(alice.page, "0.12", bobAddress);
    await expect.poll(() => answered.size, { timeout: 60_000 }).toBe(2);
    await nav(alice.page, "Overview");
    // Its note leaves the balance too; its change stays. Whether or not the first has been seen
    // settled yet, the balance is the same: the first's pending amount had already left it.
    const both = await ethUntil(
      alice.page,
      (f) => f.balance <= start.balance - first.pending - 0.12 + STEP,
    );
    const second = start.balance - first.pending - both.balance;
    expect(second).toBeGreaterThanOrEqual(0.12 - 2 * STEP);
    expect(second).toBeLessThan(0.13);
    expect(
      near(both.pending, first.pending + second, 3) ||
        near(both.pending, second, 3),
    ).toBe(true);

    // The batch settles four slots, Alice's first among them, and nothing else.
    await expect
      .poll(async () => (await poolBatches(from)).map((b) => b.settled), {
        timeout: 1_500_000,
        intervals: [5_000],
      })
      .toEqual([4]);

    // With no word from the relayer, the next sync finds the first payment's outputs in the
    // pool: it settled. The second still waits; only its own pending amount shows.
    await expect(
      alice.page
        .getByRole("status")
        .filter({ hasText: "settled with its batch" })
        .first(),
    ).toBeVisible({ timeout: 180_000 });
    await expect(waiting(alice.page)).toHaveCount(1);
    await expect(waiting(alice.page)).toContainText("Waiting for a batch");
    const settled = await ethUntil(alice.page, (f) =>
      near(f.pending, second, 3),
    );
    expect(near(settled.balance, both.balance)).toBe(true);

    // The second payment's deadline passes with its note unspent: the chain proves it can never
    // settle. Its card says so, and its funds are in the balance again.
    await pastDeadlines(async () => {
      await expect(waiting(alice.page)).toContainText(
        "No batch formed before its time ran out.",
        { timeout: 180_000 },
      );
      await expect(waiting(alice.page)).toContainText(
        "Nothing was charged, and its funds are free again.",
      );
      await expect(waiting(alice.page)).toContainText("Not settled");
      await expect(
        waiting(alice.page).getByRole("button", { name: /^Send now/ }),
      ).toHaveCount(0);
      const back = await ethUntil(alice.page, (f) => f.pending === 0);
      expect(near(back.balance, start.balance - first.pending, 3)).toBe(true);
      // Nothing else settled: no batch took the second payment.
      expect((await poolBatches(from)).map((b) => b.settled)).toEqual([4]);
    });
    // Its 0.5 ETH note is the only one that pays 0.45.
    await spendWhatCameBack(alice.page, "0.45", bobAddress);

    expect(unexpected(alice.problems), "Alice's browser").toEqual([]);
    expect(bob.problems, "Bob's browser").toEqual([]);
    expect(carol.problems, "Carol's browser").toEqual([]);
  } finally {
    await leaveQueueEmpty(alice.page);
    for (const who of [alice, bob, carol]) await who.context.close();
  }
});

test("of several batched payments, those that settled show settled and the rest come back, while the relayer no longer knows any", async ({
  browser,
}) => {
  test.skip(!seal.batchSettlement, "this deployment has no batch settlement");
  const alice = await person(browser);
  const bob = await person(browser);
  try {
    await expect(balances(alice.page)).toBeVisible({ timeout: 120_000 });
    // Six notes of 0.3 ETH: four payments settle together, two never do.
    for (let i = 0; i < 6; i++)
      await walletDeposit(alice.page, "ETH", "0.3", "idle");
    const bobAddress = await addressOf(bob.page);
    const from = await rpc.getBlockNumber();
    // The relayer tells Alice each slot's state once it queued it, then loses its records.
    const answered = await toldOnce(alice.page, "forgot");
    await nav(alice.page, "Overview");
    const start = await ethUntil(
      alice.page,
      (f) => f.balance >= 1.8 - STEP && f.pending === 0,
    );

    // Four Group payments, direct and reclaimable, fill a batch of four. Until it starts, all
    // four are pending: the balance holds their change, not their notes.
    const settling = ["0.11", "0.12", "0.13", "0.14"];
    for (const [i, value] of settling.entries())
      await batched(
        alice.page,
        value,
        bobAddress,
        i % 2 ? "Reclaimable" : "Direct",
      );
    await nav(alice.page, "Overview");
    const four = await ethUntil(alice.page, (f) => f.pending >= 0.5);
    // Their amounts, 0.5 ETH, and four Group fees, which follow the fork's gas.
    expect(four.pending).toBeLessThan(0.58);
    expect(near(four.balance + four.pending, start.balance, 5)).toBe(true);
    await batchUnderWay(4);

    // Two more while that batch is under way: they wait for a next one that never fills.
    for (const [i, value] of ["0.15", "0.16"].entries())
      await batched(
        alice.page,
        value,
        bobAddress,
        i % 2 ? "Reclaimable" : "Direct",
      );
    await expect.poll(() => answered.size, { timeout: 60_000 }).toBe(6);
    await nav(alice.page, "Overview");
    const six = await ethUntil(
      alice.page,
      (f) => f.balance <= start.balance - four.pending - 0.31 + STEP,
    );
    const unsettled = start.balance - four.pending - six.balance;
    expect(unsettled).toBeGreaterThanOrEqual(0.31 - 3 * STEP);
    // Their amounts, 0.31 ETH, and two fees, which follow the fork's gas.
    expect(unsettled).toBeLessThan(0.36);
    expect(
      near(six.pending, four.pending + unsettled, 7) ||
        near(six.pending, unsettled, 3),
    ).toBe(true);

    await expect
      .poll(async () => (await poolBatches(from)).map((b) => b.settled), {
        timeout: 1_500_000,
        intervals: [5_000],
      })
      .toEqual([4]);

    // The sync finds the four settled; the two the relayer no longer lists still hold their
    // notes, as their deadline hasn't passed.
    await expect(
      alice.page
        .getByRole("status")
        .filter({ hasText: "settled with its batch" })
        .first(),
    ).toBeVisible({ timeout: 180_000 });
    await expect(waiting(alice.page)).toHaveCount(2, { timeout: 180_000 });
    for (const card of await waiting(alice.page).all()) {
      await expect(card).toContainText("Not found");
      await expect(card).toContainText(
        "The relayer no longer lists this action.",
      );
    }
    const settled = await ethUntil(alice.page, (f) =>
      near(f.pending, unsettled, 3),
    );
    expect(near(settled.balance, six.balance)).toBe(true);

    // Past their deadline, both are provably unsettled: their funds are free again.
    await pastDeadlines(async () => {
      await expect(
        waiting(alice.page).filter({
          hasText: "No batch formed before its time ran out.",
        }),
      ).toHaveCount(2, { timeout: 180_000 });
      await expect(
        waiting(alice.page).getByRole("button", { name: /^Send now/ }),
      ).toHaveCount(0);
      const back = await ethUntil(alice.page, (f) => f.pending === 0);
      expect(near(back.balance, start.balance - four.pending, 5)).toBe(true);
      expect((await poolBatches(from)).map((b) => b.settled)).toEqual([4]);
    });
    // Only their two 0.3 ETH notes together pay 0.55: every other note is change below that.
    await spendWhatCameBack(alice.page, "0.55", bobAddress);

    expect(unexpected(alice.problems), "Alice's browser").toEqual([]);
    expect(bob.problems, "Bob's browser").toEqual([]);
  } finally {
    await leaveQueueEmpty(alice.page);
    for (const who of [alice, bob]) await who.context.close();
  }
});

/** The Transfers card's send of ETH from Idle to `to`, filled and not reviewed. */
async function fillSend(page: Page, value: string, to: string) {
  await nav(page, /^(Shielded transfers|Transfers)$/);
  const card = page.getByRole("region", { name: "Private account actions" });
  const chosen = card.getByRole("button", { name: "Transfer asset" });
  if (!(await chosen.innerText()).includes("ETH")) {
    await chosen.click();
    await page
      .getByRole("option", { name: /^ETH\b/ })
      .first()
      .click();
  }
  await card.getByRole("button", { name: "To an address" }).click();
  await recipientOf(card, to);
  await card.getByRole("textbox", { name: /^Amount/ }).fill(value);
  return card;
}

/** The form's Send now for a waiting payment (`button`), through its own review, to its receipt. */
async function sendWaitingNow(page: Page, button: Locator) {
  await button.click();
  await confirmAndFinish(page, "Send it now", /^Send now$/, "Sent now");
  await closeReceipt(page);
}

/** A send on the direct route, as the review's "Send now" choice makes it. */
async function sendDirect(page: Page, value: string, to: string) {
  await send(page, value, to, "Direct");
  const review = dock(page).getByRole("dialog", { name: REVIEW });
  // The review offers a batch only while a slot costs less than its own transaction; without
  // the choice, it sends now.
  await expect(review.getByText("Payment terms")).toBeVisible({
    timeout: 120_000,
  });
  // A quote the relayer refused while it caught up with the chain: asked again, as a person
  // would with "Try again".
  await expect(async () => {
    const again = review.getByRole("button", { name: "Try again" });
    if (await again.isVisible()) await again.click();
    await expect(again).toBeHidden({ timeout: 5_000 });
  }).toPass({ timeout: 90_000 });
  const choice = review.getByRole("group", { name: "When it settles" });
  if (await choice.isVisible())
    await choice.getByRole("radio", { name: /^Send now/ }).check();
  await confirmAndFinish(
    page,
    REVIEW,
    /^Confirm (transfer|payment)$/,
    /Payment sent|Transfer sent/,
  );
  await closeReceipt(page);
}

/** A time of day as the app says a batch's deadline: "5:58 PM". */
const TIME = String.raw`\d{1,2}:\d{2}\s?(AM|PM)`;

test("with all of a person's ETH in one note held by a waiting batched payment, a second payment says why before any proof, and goes through once that one is sent now", async ({
  browser,
}) => {
  const alice = await person(browser);
  const bob = await person(browser);
  try {
    // One deposit: one note.
    await walletDeposit(alice.page, "ETH", "0.3", "idle");
    const to = await addressOf(bob.page);
    // Its review, before anything is queued: Batched holds the only note until its batch
    // settles, as the swap's review says an order's; Send now holds nothing past its minute.
    await send(alice.page, "0.05", to, "Direct");
    await pickGroupBatch(alice.page);
    const review = dock(alice.page).getByRole("dialog", { name: REVIEW });
    await expect(review).toContainText("Held until it settles");
    await expect(review).toContainText(
      /0\.3\d* ETH · 0\.2\d* ETH returns after/,
    );
    await expect(review).toContainText(/Still spendable\s*0(\.0+)? ETH/);
    await expect(review).toContainText(
      new RegExp(
        String.raw`This payment holds 0\.3\d* ETH of your balance until its batch settles or times out \(${TIME}\); 0\.2\d* ETH of it comes back then\.`,
      ),
    );
    await expect(review).toContainText(
      "Paying several people? Send to several queues them in one batch.",
    );
    const settles = review.getByRole("group", { name: "When it settles" });
    await settles.getByRole("radio", { name: /^Send now/ }).check();
    await expect(review).not.toContainText("Held until it settles");
    await expect(review).not.toContainText("Paying several people?");
    // No one else sends Group slots: it waits for its batch, holding the only note.
    await pickGroupBatch(alice.page);
    await confirmAndFinish(
      alice.page,
      REVIEW,
      /^Confirm (transfer|payment)$/,
      "Waiting in a batch",
    );
    await closeReceipt(alice.page);

    // The second payment: nothing is free now, and the card says why, in ETH, naming the first.
    const card = await fillSend(alice.page, "0.05", to);
    await expect(card.locator("button.shield-max")).toHaveText(
      /^Private: 0(\.0*)? ETH$/,
    );
    const note = card.locator(".funds-shortfall");
    await expect(note).toContainText(
      new RegExp(
        String.raw`^Your ETH is held by a payment waiting in a batch \(0\.05\d* ETH to .+, by ${TIME}\)\.`,
      ),
    );
    await expect(note).toContainText(
      /Its change, 0\.2\d* ETH, returns when the batch settles\./,
    );
    await expect(note).not.toContainText(/shares|spendable/);
    await expect(
      card.getByRole("button", { name: "Review transfer" }),
    ).toBeDisabled();
    await expect(alice.page.getByText("Generating proof")).toHaveCount(0);
    // GroupSend can't help here: each of its payments needs a note of its own.
    await expect(note.getByRole("button")).toHaveText([
      "Send the waiting payment now",
    ]);

    // Send now: the waiting payment settles at once, and its change is free.
    await sendWaitingNow(
      alice.page,
      note.getByRole("button", { name: "Send the waiting payment now" }),
    );
    await nav(alice.page, "Activity");
    await expect(waiting(alice.page)).toHaveCount(0, { timeout: 120_000 });
    const free = await fillSend(alice.page, "0.05", to);
    await expect(free.locator(".funds-shortfall")).toHaveCount(0, {
      timeout: 120_000,
    });
    await expect(free.locator("button.shield-max")).toHaveText(
      /^Private: 0\.2\d* ETH$/,
    );
    // The second payment goes through.
    await sendDirect(alice.page, "0.05", to);
    await queueEmpty();
    expect(unexpected(alice.problems)).toEqual([]);
  } finally {
    await leaveQueueEmpty(alice.page);
    await alice.context.close();
    await bob.context.close();
  }
});

test("while two batched payments wait, a third larger than what is free now is refused before any proof, said in ETH, with the way forward", async ({
  browser,
}) => {
  const alice = await person(browser);
  const bob = await person(browser);
  try {
    // Three notes: 0.3, 0.3 and 0.1 ETH. Each payment spends the smallest note that holds it.
    for (const value of ["0.3", "0.3", "0.1"])
      await walletDeposit(alice.page, "ETH", value, "idle");
    const to = await addressOf(bob.page);
    // No one else sends Group slots: both payments wait for their batch, each over a 0.3 note.
    await batched(alice.page, "0.11", to);
    await batched(alice.page, "0.12", to);
    await nav(alice.page, "Overview");
    await expect(waiting(alice.page)).toHaveCount(2);
    const shown = await ethUntil(alice.page, (f) => f.pending >= 0.23);
    // What the two spend beyond their change is pending, and out of the balance.
    expect(shown.pending).toBeLessThan(0.26);
    expect(near(shown.balance + shown.pending, 0.7, 30)).toBe(true);

    // The send form offers what is free now: the 0.1 ETH note, never the two on their way.
    const card = await fillSend(alice.page, "0.2", to);
    await expect(card.locator("button.shield-max")).toHaveText(
      /^Private: 0\.1(0*)? ETH$/,
    );
    // More than that is refused at once, in ETH: what is on its way, what can go now, and how.
    const note = card.locator(".funds-shortfall");
    await expect(note).toContainText(
      /0\.6(0*)? ETH is held by 2 payments waiting in a batch\./,
    );
    await expect(note).toContainText(
      /Their change, 0\.3\d* ETH, returns when they settle\./,
    );
    await expect(note).toContainText(/You can send up to 0\.1(0*)? ETH now\./);
    await expect(note).not.toContainText(/shares/);
    await expect(note.getByRole("button")).toHaveText([
      /^Send the 0\.11\d* ETH payment now$/,
      /^Send the 0\.12\d* ETH payment now$/,
      /^Send 0\.1(0*)? ETH instead$/,
    ]);
    await expect(
      card.getByRole("button", { name: "Review transfer" }),
    ).toBeDisabled();
    // No proof was asked for: nothing is proving, and the two still wait.
    await expect(alice.page.getByText("Generating proof")).toHaveCount(0);

    // One way forward: send what is free now instead.
    await note
      .getByRole("button", { name: /^Send 0\.1(0*)? ETH instead$/ })
      .click();
    await expect(card.getByRole("textbox", { name: /^Amount/ })).toHaveValue(
      /^0\.1(0*)?$/,
    );
    await expect(card.locator(".funds-shortfall")).toHaveCount(0);
    await expect(
      card.getByRole("button", { name: "Review transfer" }),
    ).toBeEnabled();

    // The other: send a waiting payment now, from the card. The other one still waits.
    await card.getByRole("textbox", { name: /^Amount/ }).fill("0.2");
    await sendWaitingNow(
      alice.page,
      note.getByRole("button", { name: /^Send the 0\.11\d* ETH payment now$/ }),
    );
    const next = await fillSend(alice.page, "0.5", to);
    const one = next.locator(".funds-shortfall");
    await expect(one).toContainText(
      new RegExp(
        String.raw`0\.3(0*)? ETH is held by a payment waiting in a batch \(0\.12\d* ETH to .+, by ${TIME}\)\.`,
      ),
      { timeout: 120_000 },
    );
    await sendWaitingNow(
      alice.page,
      one.getByRole("button", { name: "Send the waiting payment now" }),
    );
    // Both settled on the direct route: their change is free again, and nothing is pending.
    await nav(alice.page, "Activity");
    await expect(waiting(alice.page)).toHaveCount(0, { timeout: 120_000 });
    await nav(alice.page, "Overview");
    const after = await ethUntil(alice.page, (f) => f.pending === 0);
    expect(after.balance).toBeGreaterThan(0.4);
    const again = await fillSend(alice.page, "0.4", to);
    await expect(again.locator(".funds-shortfall")).toHaveCount(0);
    await expect(
      again.getByRole("button", { name: "Review transfer" }),
    ).toBeEnabled();
    await queueEmpty();
    expect(unexpected(alice.problems)).toEqual([]);
  } finally {
    await leaveQueueEmpty(alice.page);
    await alice.context.close();
    await bob.context.close();
  }
});
