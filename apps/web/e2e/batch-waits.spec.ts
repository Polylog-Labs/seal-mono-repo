import { expect, test, type Page, type Route } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import withdrawQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-withdraw.json" with { type: "json" };

/**
 * A withdrawal settled in a batch, under a mocked relayer, through the app's own quotes, review,
 * follower and Activity list (fixtures/batch-waits.tsx): the review offers the batch beside the
 * action's own transaction with both fees; once queued it waits in Activity, a reload follows it
 * again, and it is recorded only once it has settled. One the relayer releases says nothing was
 * charged, and Send now sends it on a fresh direct quote for the normal fee.
 */
const RELAYER = "https://intent.sealpool.app";
const SETTLED = `0x${"5e".repeat(32)}`;
const SENT = `0x${"d1".repeat(32)}`;
const DIRECT_FEE = 400_000n; // 0.40 USDC
const BATCH_FEE = 60_000n; // 0.06 USDC

async function relayer(page: Page) {
  const state = {
    quotes: [] as { id: string; route: string }[],
    submitted: [] as string[],
    slots: new Map<string, { state: string; reason?: string }>(),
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
            slots: 4,
            quoteSeconds: 3600,
            margin: 1,
            operations: ["transfer", "withdraw"],
          },
        },
      });
    if (path === "/relay/quote") {
      const body = request.postDataJSON();
      const batch = body.route === "batch";
      const id = `${batch ? "b" : "d"}${state.quotes.length + 1}`.padEnd(
        64,
        "0",
      );
      state.quotes.push({ id, route: batch ? "batch" : "direct" });
      return route.fulfill({
        json: {
          ...withdrawQuote.body,
          ...common,
          id,
          feePosition: body.feePosition,
          fee: (batch ? BATCH_FEE : DIRECT_FEE).toString(),
          deadline: String(
            Math.floor(Date.now() / 1000) + (batch ? 3600 : 600),
          ),
          ...(batch ? { route: "batch", sizeClass: 196608 } : {}),
        },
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

async function queue(page: Page) {
  await page.getByRole("button", { name: "Withdraw 25 USDC" }).click();
  const choice = page.getByRole("group", { name: "When it settles" });
  await expect(choice).toBeVisible();
  const direct = choice.getByRole("radio", { name: /Send now/ });
  const batched = choice.getByRole("radio", { name: /Batched/ });
  await expect(direct).toBeChecked();
  await expect(choice).toContainText(
    "0.40 USDC fee · settles in about a minute",
  );
  await expect(choice).toContainText(
    "0.06 USDC fee · cheaper, settles with other actions within 60 min",
  );
  await expect(review(page)).toContainText("0.40 USDC");
  await batched.check();
  await expect(review(page)).toContainText("Within 60 min, in a batch");
  await expect(page.locator(".review-amount strong")).toHaveText("24.94 USDC");
  await page.getByRole("button", { name: /^Confirm/ }).click();
  const result = page.getByTestId("result");
  await expect(result).toContainText("Waiting in a batch");
  await expect(result).toContainText("Queued");
  await expect(result).toContainText(
    "It settles when the relayer has enough actions for a batch, by",
  );
  await expect(wait(page)).toHaveCount(1);
  await expect(wait(page)).toContainText("Withdrawal");
  await expect(wait(page)).toContainText("24.94 USDC");
  await expect(wait(page)).toContainText("Waiting for a batch");
  await expect(
    wait(page).getByRole("button", { name: "Send now" }),
  ).toBeVisible();
  // Not in Activity until it has settled.
  await expect(page.getByTestId("activity").locator("li")).toHaveCount(0);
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

  // Followed again after a reload: the wait is the account's.
  await page.reload();
  await expect(wait(page)).toContainText("Waiting for a batch");
  relay.slots.set(slot, { state: "aggregating" });
  await expect(wait(page)).toContainText("Batch being proved");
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

test("a released batched withdrawal charged nothing, and Send now sends it for the normal fee", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/batch-waits.html");
  await queue(page);
  const [slot] = relay.submitted;
  relay.slots.set(slot, { state: "released" });
  await expect(wait(page)).toContainText("Not settled");
  await expect(wait(page)).toContainText(
    "The relayer dropped it, as no batch could settle it in time.",
  );
  await expect(wait(page)).toContainText(
    "Nothing was charged, and its funds are free again.",
  );
  await expect(
    wait(page).getByRole("button", { name: "Dismiss" }),
  ).toBeVisible();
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
