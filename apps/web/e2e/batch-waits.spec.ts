import { expect, test, type Page, type Route } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import withdrawQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-withdraw.json" with { type: "json" };

/**
 * A withdrawal settled in a batch, under a mocked relayer, through the app's own quotes, review,
 * follower and Activity list (fixtures/batch-waits.tsx): the review offers the batch beside the
 * action's own transaction, each tier and wait with its own quote, and recommends one from the
 * relayer's queue (`GET /relay/batch`); once queued it waits in Activity with the queue's
 * coverage, a reload follows it again, and it is recorded only once it has settled. One the
 * relayer releases says nothing was charged, and Send now sends it on a fresh direct quote for
 * the normal fee.
 */
const RELAYER = "https://intent.sealpool.app";
const SETTLED = `0x${"5e".repeat(32)}`;
const SENT = `0x${"d1".repeat(32)}`;
const DIRECT_FEE = 400_000n; // 0.40 USDC
/** Each tier's fee: Saver (16) the cheapest, Group (4) the dearest. */
const TIER_FEE: Record<number, bigint> = {
  4: 160_000n, // 0.16 USDC
  8: 60_000n, // 0.06 USDC
  16: 40_000n, // 0.04 USDC
};
const GWEI = 1_000_000_000;

/** The relayer's queue (`GET /relay/batch`): who waits, its gas against its median, its odds. */
function batchState({
  queued = 0,
  coverageBps = 0,
  baseGwei = 10,
  probability = 0.2,
  inFlightSlots,
}: {
  queued?: number;
  coverageBps?: number;
  baseGwei?: number;
  probability?: number;
  /** A batch under way of this many slots. */
  inFlightSlots?: number;
} = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    enabled: true,
    operations: ["transfer", "withdraw"],
    slots: 16,
    tiers: [4, 8, 16],
    defaultTier: 8,
    windows: [3600, 14400, 43200],
    marginBps: 1000,
    block: 100,
    updatedAt: now,
    queue: {
      queued,
      oldestWaitSeconds: queued ? 900 : null,
      coverageBps,
      triggerGasPriceWei: String(8.4 * GWEI),
      toFill: { "4": 0, "8": 3, "16": 11 },
      nextDeadline: queued ? now + 2700 : null,
    },
    inFlight: inFlightSlots
      ? {
          stage: "aggregating",
          slots: inFlightSlots,
          startedAt: now - 30,
          etaSeconds: 120,
        }
      : null,
    gas: {
      priceWei: String((baseGwei * 1.125 + 1) * GWEI),
      baseFeeWei: String(baseGwei * GWEI),
      median30dWei: String(10 * GWEI),
      hours: 720,
      since: now - 30 * 86400,
      source: "ethereum-mainnet",
    },
    forecast: [4, 8, 16].flatMap((tier) =>
      [3600, 14400, 43200].map((window) => ({
        tier,
        window,
        etaSeconds: tier * 300,
        probability,
      })),
    ),
    history: {
      admitted24h: 40,
      settled24h: 36,
      batches24h: 4,
      medianWaitSeconds: 2400,
      lastSettledAt: now - 3600,
      aggregationSeconds: 240,
    },
  };
}

async function relayer(page: Page) {
  const state = {
    quotes: [] as {
      id: string;
      route: string;
      tier?: number;
      timeoutSeconds?: number;
    }[],
    submitted: [] as string[],
    slots: new Map<string, { state: string; reason?: string }>(),
    /** What `GET /relay/batch` says now: no one waiting and gas at its median, unless set. */
    queue: batchState(),
    queueReads: 0,
    /** The slot status stops answering (503). */
    down: false,
    statusReads: 0,
  };
  const common = {
    chainId: String(mock.chainId),
    pool: mock.sealPool!.pool,
    submissionKey: testXWingKey("49"),
  };
  await page.route(`${RELAYER}/**`, async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({
        json: {
          ...relayInfo.body,
          ...common,
          batch: {
            slots: 16,
            operations: ["transfer", "withdraw"],
            tiers: [4, 8, 16],
            defaultTier: 8,
            windows: [3600, 14400, 43200],
          },
        },
      });
    if (path === "/relay/batch") {
      state.queueReads++;
      return route.fulfill({ json: state.queue });
    }
    if (path === "/relay/quote") {
      const body = request.postDataJSON();
      const quote = (tier?: 4 | 8 | 16, window?: number) => {
        const id = `${tier ? "b" : "d"}${state.quotes.length + 1}`.padEnd(
          64,
          "0",
        );
        state.quotes.push({
          id,
          route: tier ? "batch" : "direct",
          ...(tier ? { tier, timeoutSeconds: window } : {}),
        });
        return {
          ...withdrawQuote.body,
          ...common,
          id,
          feePosition: body.feePosition,
          fee: (tier ? TIER_FEE[tier] : DIRECT_FEE).toString(),
          deadline: String(Math.floor(Date.now() / 1000) + (window ?? 600)),
          ...(tier ? { route: "batch", tier, sizeClass: 196608 } : {}),
        };
      };
      // The batch route answers every tier at every wait at once.
      return route.fulfill({
        json:
          body.route === "batch"
            ? {
                quotes: ([4, 8, 16] as const).flatMap((tier) =>
                  [3600, 14400, 43200].map((window) => ({
                    window,
                    quote: quote(tier, window),
                  })),
                ),
              }
            : quote(),
      });
    }
    if (path === "/relay/submit") {
      const id = request.postDataJSON().quote.id as string;
      state.submitted.push(id);
      if (id.startsWith("b")) {
        state.slots.set(id, { state: "queued" });
        return route.fulfill({ status: 202, json: { state: "queued" } });
      }
      return route.fulfill({
        status: 202,
        json: {
          state: "broadcast",
          executionState: "broadcast",
          transactionHash: SENT,
        },
      });
    }
    if (path.startsWith("/relay/status/")) {
      state.statusReads++;
      if (state.down)
        return route.fulfill({
          status: 503,
          json: { error: "Service unavailable" },
        });
      const id = decodeURIComponent(path.slice("/relay/status/".length));
      const slot = state.slots.get(id);
      if (slot)
        return route.fulfill({
          json: {
            ...slot,
            ...(slot.state === "settled" ? { transactionHash: SETTLED } : {}),
          },
        });
      return route.fulfill({
        json: {
          state: "confirmed",
          executionState: "confirmed",
          transactionHash: SENT,
        },
      });
    }
    return route.fulfill({ status: 404 });
  });
  return state;
}

const review = (page: Page) =>
  page.getByRole("complementary", { name: "Transaction review" });
const wait = (page: Page) => page.locator("ul.activity-batch-waits > li");

const choice = (page: Page) =>
  page.getByRole("group", { name: "When it settles" });
const advice = (page: Page) => choice(page).locator(".review-batch-advice");
const tiers = (page: Page) =>
  choice(page).getByRole("radiogroup", { name: "Cheaper if you can wait" });
const windows = (page: Page) =>
  choice(page).getByRole("radiogroup", { name: "How long it may wait" });

/** Opens the review, which recommends sending now while no one waits. */
async function open(page: Page) {
  await page.getByRole("button", { name: "Withdraw 25 USDC" }).click();
  await expect(choice(page)).toBeVisible();
  await expect(choice(page)).toContainText(
    "0.40 USDC fee · settles in about a minute",
  );
}

async function confirmQueued(page: Page, amount: string) {
  await expect(page.locator(".review-amount strong")).toHaveText(amount);
  await page.getByRole("button", { name: /^Confirm/ }).click();
  const result = page.getByTestId("result");
  await expect(result).toContainText("Waiting in a batch");
  await expect(result).toContainText("Queued");
  await expect(result).toContainText(
    "It settles when the relayer has enough actions for a batch, by",
  );
  await expect(wait(page)).toHaveCount(1);
  await expect(wait(page)).toContainText("Withdrawal");
  await expect(wait(page)).toContainText(amount);
  await expect(wait(page)).toContainText("Waiting for a batch");
  await expect(
    wait(page).getByRole("button", { name: "Send now" }),
  ).toBeVisible();
  // Not in Activity until it has settled.
  await expect(page.getByTestId("activity").locator("li")).toHaveCount(0);
}

async function queue(page: Page) {
  await open(page);
  const direct = choice(page).getByRole("radio", { name: /^Send now/ });
  const batched = choice(page).getByRole("radio", { name: /^Batched/ });
  await expect(direct).toBeChecked();
  await expect(advice(page)).toHaveAttribute("data-advice", "quiet");
  await expect(advice(page)).toHaveText(
    "Recommended: Send now No one else is waiting. A batch may not form in time; settling now costs 0.40 USDC.",
  );
  await expect(choice(page)).toContainText(
    /0\.06 USDC fee · settles with other actions by \d{1,2}:\d{2} [AP]M/,
  );
  await expect(review(page)).toContainText("0.40 USDC");
  // Sent now, it holds nothing past its minute: the review says nothing of a hold.
  await expect(review(page)).not.toContainText("Held until it settles");
  await batched.check();
  // Batched, it holds its whole note until its batch settles, as the swap says an order's.
  await expect(review(page)).toContainText("Held until it settles");
  await expect(review(page)).toContainText(
    "100.00 USDC · 75.00 USDC returns after",
  );
  await expect(review(page)).toContainText(/Still spendable\s*0\.00 USDC/);
  await expect(page.locator(".funds-review")).toContainText(
    /This withdrawal holds 100\.00 USDC of your balance until its batch settles or times out \(\d{1,2}:\d{2} [AP]M\); 75\.00 USDC of it comes back then\./,
  );
  // Beside it, the way to queue several payments in one batch.
  await expect(page.locator(".funds-review")).toContainText(
    "Paying several people? Send to several queues them in one batch.",
  );
  await expect(
    page.locator(".funds-review").getByRole("button", {
      name: "Send to several",
    }),
  ).toBeEnabled();
  await direct.check();
  await expect(review(page)).not.toContainText("Held until it settles");
  await expect(page.locator(".funds-review")).not.toContainText(
    "Paying several people?",
  );
  await batched.check();
  // Each tier its own fee, quoted at the wait picked; Saver the cheapest.
  await expect(tiers(page).locator('[data-tier="8"]')).toContainText(
    "Standard",
  );
  await expect(tiers(page).locator('[data-tier="8"]')).toContainText(
    "0.06 USDC · saves 85%",
  );
  await expect(tiers(page).locator('[data-tier="16"]')).toContainText("Saver");
  await expect(tiers(page).locator('[data-tier="16"]')).toContainText(
    "Cheapest",
  );
  await expect(tiers(page).locator('[data-tier="16"]')).toContainText(
    "0.04 USDC · saves 90%",
  );
  await expect(tiers(page).locator('[data-tier="4"]')).toContainText(
    "0.16 USDC · saves 60%",
  );
  await expect(
    tiers(page).getByRole("radio", { name: /Standard/ }),
  ).toBeChecked();
  await expect(windows(page).getByRole("radio", { name: "1 h" })).toBeChecked();
  await expect(review(page)).toContainText("Within 1 hour, in a batch");
  await confirmQueued(page, "24.94 USDC");
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("fixture:started")) {
      localStorage.clear();
      sessionStorage.setItem("fixture:started", "1");
    }
  });
});

test("a batched withdrawal waits in Activity, across a reload, until its batch settles", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/batch-waits.html");
  await queue(page);
  const [slot] = relay.submitted;
  expect(slot.startsWith("b")).toBe(true);

  // While it waits, its card shows the relayer's queue.
  relay.queue = batchState({ queued: 3, coverageBps: 4200 });
  await expect(wait(page).getByRole("meter")).toHaveAttribute(
    "aria-valuenow",
    "42",
  );
  await expect(wait(page)).toContainText("42% covered");
  // Its batch would take the 3 queued: itself and 2 others.
  await expect(wait(page)).toContainText("2 other proofs in its batch");
  await expect(wait(page)).toContainText("starts at 8.4 gwei or less");
  await expect(wait(page)).toContainText("likely in about 40 min");
  await expect(wait(page)).toContainText(
    /times out at \d{1,2}:\d{2} [AP]M, in \d+ min/,
  );

  // Followed again after a reload: the wait is the account's.
  await page.reload();
  await expect(wait(page)).toContainText("Waiting for a batch");
  relay.slots.set(slot, { state: "aggregating" });
  relay.queue = batchState({ inFlightSlots: 5 });
  await expect(wait(page)).toContainText("Batch being proved");
  // Under way: the batch's own size, and its timeout, with no coverage bar.
  await expect(wait(page)).toContainText("4 other proofs in its batch");
  await expect(wait(page)).toContainText(/times out at \d{1,2}:\d{2} [AP]M/);
  await expect(wait(page).getByRole("meter")).toHaveCount(0);
  await expect(wait(page)).toContainText(
    "The relayer is proving the batch this action is in. It settles in a few minutes.",
  );
  // Under way: no longer sent now.
  await expect(
    wait(page).getByRole("button", { name: "Send now" }),
  ).toHaveCount(0);
  await expect(page.getByTestId("activity").locator("li")).toHaveCount(0);
  relay.slots.set(slot, { state: "settling" });
  await expect(wait(page)).toContainText(
    "Its batch is being settled on chain.",
  );
  relay.slots.set(slot, { state: "settled" });

  await expect(
    page.getByRole("status").filter({ hasText: "settled with its batch" }),
  ).toContainText("Withdrawal settled with its batch: 24.94 USDC.");
  const entry = page.getByTestId("activity").locator("li");
  await expect(entry).toHaveCount(1);
  await expect(entry).toHaveText("Withdrawal 24.94 USDC");
  await expect(entry).toHaveAttribute("data-hash", SETTLED);
  await expect(wait(page)).toHaveCount(0);
  // Only the batch was submitted: nothing went on the direct route.
  expect(relay.submitted).toEqual([slot]);
});

test("a batched withdrawal the relayer dropped keeps its funds held, and Send now sends it for the normal fee", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/batch-waits.html");
  await queue(page);
  const [slot] = relay.submitted;
  relay.slots.set(slot, { state: "released" });
  await expect(wait(page)).toContainText("Not settled yet");
  await expect(wait(page)).toContainText(
    "The relayer dropped it, as no batch could settle it in time.",
  );
  // It can still settle until its deadline, so it stays listed.
  await expect(wait(page)).toContainText(
    /Nothing has been charged\. It could still settle until \d{1,2}:\d{2} [AP]M, so its funds stay held until then\./,
  );
  await expect(wait(page)).toContainText(
    "It spends the same funds, so it can’t pay twice.",
  );
  await expect(wait(page).getByRole("button", { name: "Dismiss" })).toHaveCount(
    0,
  );
  const quotes = relay.quotes.length;

  await wait(page).getByRole("button", { name: "Send now" }).click();
  await expect(
    page.getByRole("heading", { name: "Send it now" }),
  ).toBeVisible();
  // A fresh quote on the direct route.
  expect(relay.quotes.slice(quotes).map((q) => q.route)).toEqual(["direct"]);
  await expect(review(page)).toContainText("Relay fee");
  await expect(review(page)).toContainText("0.40 USDC");
  await expect(review(page)).toContainText("Batch fee");
  await expect(review(page)).toContainText("Not charged");
  await expect(page.locator(".funds-review")).toContainText(
    "It’s proved again and sent in its own transaction now, for the normal relay fee instead of the batch fee.",
  );
  // The review's confirm button, not the wait's own Send now in Activity.
  await page
    .locator("section.panel")
    .filter({ has: page.getByRole("heading", { name: "Send it now" }) })
    .getByRole("button", { name: "Send now" })
    .click();

  const result = page.getByTestId("result");
  await expect(result).toContainText("Sent now");
  await expect(result).toContainText(
    "It settled in its own transaction. Its batch slot is skipped and never charged.",
  );
  expect(relay.submitted).toHaveLength(2);
  expect(relay.submitted[1].startsWith("d")).toBe(true);
  await expect(wait(page)).toHaveCount(0);
  const entry = page.getByTestId("activity").locator("li");
  await expect(entry).toHaveCount(1);
  await expect(entry).toHaveAttribute("data-hash", SENT);
});

/** The one batched action's in-flight record id, as the account keeps it. */
const recordId = (page: Page) =>
  page.evaluate(
    () =>
      (
        JSON.parse(localStorage.getItem("fixture:inflight")!) as {
          id: string;
        }[]
      )[0].id,
  );
/** What the sync reads from the chain for it (`fixtureChain`). */
const chain = (page: Page, id: string, state: "mined" | "expired") =>
  page.evaluate(
    ([id, state]) =>
      (
        window as unknown as {
          fixtureChain: (id: string, state: string) => void;
        }
      ).fixtureChain(id, state),
    [id, state] as const,
  );
/** The relayer is asked nothing more about its slot. */
async function notFollowed(relay: { statusReads: number }) {
  const reads = relay.statusReads;
  await new Promise((done) => setTimeout(done, 1_500));
  expect(relay.statusReads).toBe(reads);
}

test("a batched withdrawal the relayer stops reporting on expires as the chain says, its funds free again", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/batch-waits.html");
  await queue(page);
  // The relayer said it was queued, then stops answering.
  await expect.poll(() => relay.statusReads).toBeGreaterThan(0);
  relay.down = true;
  const id = await recordId(page);
  await expect(wait(page)).toContainText("Waiting for a batch");
  // The sync finds its deadline passed with its notes unspent.
  await chain(page, id, "expired");
  await expect(wait(page)).toContainText("Not settled");
  await expect(wait(page)).toContainText(
    "No batch formed before its time ran out.",
  );
  await expect(wait(page)).toContainText(
    "Nothing was charged, and its funds are free again.",
  );
  await expect(
    wait(page).getByRole("button", { name: "Send now" }),
  ).toHaveCount(0);
  await expect(
    wait(page).getByRole("button", { name: "Dismiss" }),
  ).toBeVisible();
  await notFollowed(relay);
  await expect(page.getByTestId("activity").locator("li")).toHaveCount(0);
});

test("a batched withdrawal the relayer stops reporting on settles as the chain says", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/batch-waits.html");
  await queue(page);
  await expect.poll(() => relay.statusReads).toBeGreaterThan(0);
  relay.down = true;
  const id = await recordId(page);
  // The sync finds its outputs in the pool and its notes spent.
  await chain(page, id, "mined");
  await expect(
    page.getByRole("status").filter({ hasText: "settled with its batch" }),
  ).toContainText("Withdrawal settled with its batch: 24.94 USDC.");
  await expect(wait(page)).toHaveCount(0);
  await expect(page.getByTestId("activity").locator("li")).toHaveText(
    "Withdrawal 24.94 USDC",
  );
  await notFollowed(relay);
});

test("the review recommends a batch the queue will likely fill, at the tier and wait picked", async ({
  page,
}) => {
  const relay = await relayer(page);
  relay.queue = batchState({ queued: 6, coverageBps: 7000, probability: 0.8 });
  await page.goto("/e2e/fixtures/batch-waits.html");
  await open(page);
  // Picked for the person until they pick a way themselves.
  await expect(
    choice(page).getByRole("radio", { name: /^Batched/ }),
  ).toBeChecked();
  await expect(advice(page)).toHaveAttribute("data-advice", "likely");
  await expect(advice(page)).toContainText(
    "Recommended: Batched 6 others are waiting.",
  );
  await expect(advice(page)).toContainText(
    /Likely included within about 40 min \(by \d{1,2}:\d{2} [AP]M at the latest\)\. Save about 85%\./,
  );

  // A longer wait shows each tier's fee from the same answer.
  await windows(page).getByText("4 h").click();
  await expect(tiers(page).locator('[data-tier="16"]')).toContainText(
    "0.04 USDC · saves 90%",
  );
  await tiers(page).getByText("Saver").click();
  await expect(review(page)).toContainText("Within 4 hours, in a batch");
  await expect(
    choice(page).getByRole("radio", { name: /^Batched/ }),
  ).toBeChecked();
  const batchQuotes = relay.quotes.filter((q) => q.route === "batch");
  expect(
    batchQuotes.some((q) => q.tier === 16 && q.timeoutSeconds === 14400),
  ).toBe(true);
  await confirmQueued(page, "24.96 USDC");
  // The slot sent is the one picked: Saver, waiting up to 4 hours.
  const sent = relay.quotes.find((q) => q.id === relay.submitted[0])!;
  expect(sent).toMatchObject({ tier: 16, timeoutSeconds: 14400 });
});

test("the review says gas is high but still recommends sending now while no batch is likely", async ({
  page,
}) => {
  const relay = await relayer(page);
  relay.queue = batchState({ queued: 1, coverageBps: 1500, baseGwei: 13 });
  await page.goto("/e2e/fixtures/batch-waits.html");
  await open(page);
  await expect(advice(page)).toHaveAttribute("data-advice", "gas-high");
  await expect(advice(page)).toHaveText(
    "Recommended: Send now Only 1 other is waiting. Gas is 1.3× the median. Waiting may lower your batch fee. A batch may not form in time; settling now costs 0.40 USDC.",
  );
  await expect(
    choice(page).getByRole("radio", { name: /^Send now/ }),
  ).toBeChecked();
  // The queue is read again while the review is open (every 12 s): a queue that fills changes it.
  const reads = relay.queueReads;
  relay.queue = batchState({ queued: 5, coverageBps: 6000, baseGwei: 13 });
  await expect(advice(page)).toHaveAttribute("data-advice", "likely", {
    timeout: 20_000,
  });
  expect(relay.queueReads).toBeGreaterThan(reads);
  await expect(
    choice(page).getByRole("radio", { name: /^Batched/ }),
  ).toBeChecked();
});
