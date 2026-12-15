import { xwingPublicKey } from "@seal-pool/sdk";
import { expect, test, type Page, type Route } from "./fixtures/test";
import { paymentAddress } from "../src/files";
import mock from "../test-support/fork-deployment.ts";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };

/**
 * Several direct payments in one batch, under a mocked relayer, through the app's own group
 * (fixtures/group-send.tsx): rows of recipient and amount, each its own slot with its own notes,
 * how many fit the free notes, a group of 4 on a batch of 4 while the queue is quiet, and each
 * row's progress, one failed row tried again or sent now while the others still go.
 */
const RELAYER = "https://intent.sealpool.app";
const DIRECT_FEE = 400_000n; // 0.40 USDC
const TIER_FEE: Record<number, bigint> = {
  4: 160_000n,
  8: 60_000n,
  16: 40_000n,
};
const to = (seed: number) =>
  paymentAddress({
    spendKeyHash: BigInt(seed),
    viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(seed), "viewing"),
  });

async function relayer(
  page: Page,
  { queued = 0, windows = [3600, 14400, 43200], failFresh = false } = {},
) {
  const state = {
    quotes: [] as {
      id: string;
      route: string;
      tier?: number;
      timeoutSeconds?: number;
      newRoot?: boolean;
    }[],
    submitted: [] as string[],
    /** Batch submissions to refuse, by their order (1 = the first). */
    refuse: new Set<number>(),
    batchSubmits: 0,
  };
  const common = {
    chainId: String(mock.chainId),
    pool: mock.sealPool!.pool,
    submissionKey: testXWingKey("49"),
  };
  const nowS = () => Math.floor(Date.now() / 1000);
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
            windows,
          },
        },
      });
    if (path === "/relay/batch")
      return route.fulfill({
        json: {
          enabled: true,
          operations: ["transfer", "withdraw"],
          slots: 16,
          tiers: [4, 8, 16],
          defaultTier: 8,
          windows,
          marginBps: 1000,
          block: 100,
          updatedAt: nowS(),
          queue: {
            queued,
            oldestWaitSeconds: queued ? 600 : null,
            coverageBps: queued * 900,
            triggerGasPriceWei: null,
            toFill: { "4": 4, "8": 8, "16": 16 },
            nextDeadline: null,
          },
          inFlight: null,
          gas: {
            priceWei: "12250000000",
            baseFeeWei: "10000000000",
            median30dWei: "10000000000",
            hours: 720,
            since: nowS() - 2592000,
            source: "ethereum-mainnet",
          },
          forecast: [],
          history: {
            admitted24h: 0,
            settled24h: 0,
            batches24h: 0,
            medianWaitSeconds: null,
            lastSettledAt: null,
            aggregationSeconds: null,
          },
        },
      });
    if (path === "/relay/quote") {
      const body = request.postDataJSON();
      if (failFresh && body.newRoot) return route.fulfill({ status: 503 });
      const quote = (tier?: 4 | 8 | 16, window?: number) => {
        const id = `${tier ? "b" : "d"}${state.quotes.length + 1}`.padEnd(
          64,
          "0",
        );
        state.quotes.push({
          id,
          route: tier ? "batch" : "direct",
          ...(tier
            ? {
                tier,
                timeoutSeconds: window,
                newRoot: Boolean(body.newRoot),
              }
            : {}),
        });
        return {
          ...transferQuote.body,
          ...common,
          id,
          feePosition: body.feePosition,
          newRoot: Boolean(body.newRoot),
          fee: (tier ? TIER_FEE[tier] : DIRECT_FEE).toString(),
          deadline: String(nowS() + (window ?? 600)),
          ...(tier ? { route: "batch", tier, sizeClass: 393_216 } : {}),
        };
      };
      // The batch route answers every tier at every wait at once.
      return route.fulfill({
        json:
          body.route === "batch"
            ? {
                quotes: ([4, 8, 16] as const).flatMap((tier) =>
                  windows.map((window) => ({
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
      if (id.startsWith("b") && state.refuse.has(++state.batchSubmits))
        return route.fulfill({
          status: 409,
          json: { error: "simulation_failed", reason: "Busy" },
        });
      state.submitted.push(id);
      return route.fulfill({
        status: 202,
        json: id.startsWith("b")
          ? { state: "queued" }
          : {
              state: "broadcast",
              executionState: "broadcast",
              transactionHash: `0x${"d1".repeat(32)}`,
            },
      });
    }
    return route.fulfill({ status: 404 });
  });
  return state;
}

const group = (page: Page) =>
  page.getByRole("form", { name: "Send to several" });
const reviewed = (page: Page) =>
  page.getByRole("region", { name: "Review payments" });
const row = (page: Page, index: number) =>
  reviewed(page).locator(`[data-row="${index}"]`);
const sent = async (page: Page) =>
  JSON.parse(
    (await page.getByTestId("sent").textContent({ timeout: 1000 })) || "[]",
  ) as {
    to: string;
    notes?: string[];
    tier?: number;
    window?: number;
    fresh?: boolean;
    now?: true;
  }[];
const cm = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

async function fill(page: Page, amounts: string[]) {
  for (let i = 2; i < amounts.length; i++)
    await group(page).getByRole("button", { name: "Add recipient" }).click();
  for (const [i, amount] of amounts.entries()) {
    await group(page)
      .getByRole("textbox", { name: `Recipient ${i + 1}` })
      .fill(to(i + 1));
    await group(page)
      .getByRole("textbox", { name: `Amount ${i + 1}` })
      .fill(amount);
  }
}

test("a group of 4 on a quiet queue shares a batch of 4, and sends the 3 that fit their own notes", async ({
  page,
}) => {
  const relay = await relayer(page);
  // The second slot is refused once: it fails alone, and is tried again.
  relay.refuse.add(2);
  await page.goto("/e2e/fixtures/group-send.html?notes=30,12,10,10,2");
  await fill(page, ["10", "10", "10", "10"]);
  await group(page).getByRole("button", { name: "Review 4 payments" }).click();

  const tiers = reviewed(page).getByRole("radiogroup", {
    name: "Cheaper if you can wait",
  });
  // 4 payments, no one else waiting: a batch of 4.
  await expect(tiers.getByRole("radio", { name: /Group/ })).toBeChecked();
  await expect(tiers.locator('[data-tier="4"]')).toContainText(
    "0.16 USDC each · saves 60%",
  );
  await expect(tiers.locator('[data-tier="16"]')).toContainText(
    "0.04 USDC each · saves 90%",
  );
  // 10.16 USDC each: the 12 alone, the 30 alone, the 10 and the 2 together; none left for the 4th.
  await expect(reviewed(page).getByRole("note")).toHaveText(
    "3 of 4 fit: each send in a batch needs its own notes, and your free notes cover only these. Send the rest after these settle, when their change is free again.",
  );
  await expect(row(page, 3)).toContainText(
    "Doesn’t fit: needs notes freed first",
  );
  await expect(row(page, 0)).toContainText("Fits");
  await expect(reviewed(page)).toContainText("0.16 USDC per payment, on top");
  await expect(reviewed(page)).toContainText("Within 1 hour, in a batch");
  await reviewed(page)
    .getByRole("button", { name: "Send 3 in a batch" })
    .click();

  await expect(row(page, 0)).toContainText(/Waiting in a batch, by \d/);
  await expect(row(page, 1)).toContainText("Not sent:");
  // A failed row doesn't stop the others.
  await expect(row(page, 2)).toContainText(/Waiting in a batch, by \d/);
  await expect(row(page, 3)).toContainText(
    "Not sent: needs notes freed first, after these settle",
  );
  await row(page, 1).getByRole("button", { name: "Try again" }).click();
  await expect(row(page, 1)).toContainText(/Waiting in a batch, by \d/);
  await expect(reviewed(page).getByRole("heading")).toHaveText(
    "3 payments waiting in a batch",
  );
  await expect(
    reviewed(page).getByRole("button", { name: "Done" }),
  ).toBeVisible();

  // Each its own slot, at the tier and wait picked, with its own notes, one after another.
  const slots = await sent(page);
  expect(slots.map((slot) => [slot.to, slot.notes])).toEqual([
    [to(1), [cm(2)]],
    [to(3), [cm(3), cm(5)]],
    [to(2), [cm(1)]],
  ]);
  expect(slots.every((slot) => slot.tier === 4 && slot.window === 3600)).toBe(
    true,
  );
  const ids = relay.submitted;
  expect(new Set(ids).size).toBe(3);
  expect(
    relay.quotes
      .filter((q) => ids.includes(q.id))
      .every((q) => q.tier === 4 && q.timeoutSeconds === 3600),
  ).toBe(true);
});

test("a failed row can be sent now, and a busy queue keeps the relayer's default tier", async ({
  page,
}) => {
  const relay = await relayer(page, { queued: 6 });
  relay.refuse.add(1);
  await page.goto("/e2e/fixtures/group-send.html?notes=30,30,30,30");
  await fill(page, ["5", "6", "7", "8"]);
  await group(page).getByRole("button", { name: "Review 4 payments" }).click();
  const tiers = reviewed(page).getByRole("radiogroup", {
    name: "Cheaper if you can wait",
  });
  await expect(tiers.getByRole("radio", { name: /Standard/ })).toBeChecked();
  await expect(reviewed(page).getByRole("note")).toHaveCount(0);
  // A longer wait, picked before sending.
  await reviewed(page).getByText("12 h").click();
  await expect(reviewed(page)).toContainText("Within 12 hours, in a batch");
  await reviewed(page)
    .getByRole("button", { name: "Send 4 in a batch" })
    .click();
  await expect(row(page, 0)).toContainText("Not sent:");
  for (const i of [1, 2, 3])
    await expect(row(page, i)).toContainText(/Waiting in a batch, by \d/);
  await row(page, 0).getByRole("button", { name: "Send now" }).click();
  await expect(row(page, 0)).toContainText("Sent now");
  const slots = await sent(page);
  expect(slots.filter((slot) => slot.now).map((slot) => slot.to)).toEqual([
    to(1),
  ]);
  expect(
    slots
      .filter((slot) => !slot.now)
      .every((slot) => slot.tier === 8 && slot.window === 43200),
  ).toBe(true);
  // Sent now on a direct quote.
  expect(relay.submitted.at(-1)!.startsWith("d")).toBe(true);
});

test("notes no committed root holds yet keep the group to an hour", async ({
  page,
}) => {
  const relay = await relayer(page);
  await page.goto("/e2e/fixtures/group-send.html?notes=20,20*");
  await fill(page, ["5", "5"]);
  await group(page).getByRole("button", { name: "Review 2 payments" }).click();
  const windows = reviewed(page).getByRole("radiogroup", {
    name: "How long it may wait",
  });
  await expect(windows.getByRole("radio")).toHaveCount(1);
  await expect(windows).toContainText(
    "Your newest funds aren’t in a committed root yet, so this can wait an hour at most.",
  );
  await reviewed(page)
    .getByRole("button", { name: "Send 2 in a batch" })
    .click();
  await expect(row(page, 1)).toContainText(/Waiting in a batch, by \d/);
  const slots = await sent(page);
  expect(slots.map((slot) => [slot.notes, slot.fresh])).toEqual([
    [[cm(1)], false],
    [[cm(2)], true],
  ]);
  // The fresh slot's quote names the current root.
  const fresh = relay.quotes.find((q) => q.id === relay.submitted[1])!;
  expect(fresh).toMatchObject({ newRoot: true, timeoutSeconds: 3600 });
});

test("longer waits use only notes in a committed root", async ({ page }) => {
  const relay = await relayer(page, { windows: [14400, 43200] });
  await page.goto("/e2e/fixtures/group-send.html?notes=20*,20");
  await fill(page, ["5", "5"]);
  await group(page).getByRole("button", { name: "Review 2 payments" }).click();
  const review = reviewed(page);
  await expect(review.getByRole("note")).toContainText("1 of 2 fit");
  await expect(review).toContainText("Within 4 hours, in a batch");
  await expect(review).toContainText(
    "Only notes in a committed root can join this batch.",
  );
  await review.getByRole("button", { name: "Send 1 in a batch" }).click();
  await expect(row(page, 0)).toContainText("Waiting in a batch");
  await expect(row(page, 1)).toContainText("Not sent");
  expect(await sent(page)).toMatchObject([
    { notes: [cm(2)], fresh: false, window: 14400 },
  ]);
  expect(relay.quotes.every((q) => !q.newRoot)).toBe(true);
  expect(relay.submitted).toHaveLength(1);
});

test("longer waits do not offer to send uncommitted notes", async ({
  page,
}) => {
  const relay = await relayer(page, { windows: [43200] });
  await page.goto("/e2e/fixtures/group-send.html?notes=20*,20*");
  await fill(page, ["5", "5"]);
  await group(page).getByRole("button", { name: "Review 2 payments" }).click();
  const review = reviewed(page);
  await expect(review.getByRole("note")).toContainText("None of these fit");
  await expect(review).toContainText(
    "This relayer doesn’t offer a one-hour wait.",
  );
  await expect(
    review.getByRole("button", { name: "Send 0 in a batch" }),
  ).toBeDisabled();
  expect(relay.quotes.every((q) => !q.newRoot)).toBe(true);
  expect(relay.submitted).toEqual([]);
});

test("a failed quote for the current root ends the loading state", async ({
  page,
}) => {
  await relayer(page, { failFresh: true });
  await page.goto("/e2e/fixtures/group-send.html?notes=20,20*");
  await fill(page, ["5", "5"]);
  await group(page).getByRole("button", { name: "Review 2 payments" }).click();
  await expect(reviewed(page)).toContainText("No fee for this batch");
});

test("up to 16 recipients", async ({ page }) => {
  await relayer(page);
  await page.goto("/e2e/fixtures/group-send.html");
  for (let i = 2; i < 16; i++)
    await group(page).getByRole("button", { name: "Add recipient" }).click();
  await expect(group(page).locator(".group-send-row")).toHaveCount(16);
  await expect(
    group(page).getByRole("button", { name: "Up to 16 recipients" }),
  ).toBeDisabled();
});

test("on a phone, paste, change and remove affect only the chosen recipient", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await relayer(page);
  await page.goto("/e2e/fixtures/group-send.html");
  const form = group(page);
  const rows = form.getByRole("listitem");
  const first = rows.nth(0);
  const second = rows.nth(1);
  await expect(
    form.getByRole("button", { name: "Scan SEAL address QR code" }),
  ).toHaveCount(2);
  await first.getByRole("textbox", { name: "Recipient 1" }).fill("invalid");
  await expect(first.getByRole("alert")).toBeVisible();
  await expect(second.getByRole("alert")).toHaveCount(0);
  await first.getByRole("textbox", { name: "Amount 1" }).fill("2.5");
  await page.evaluate((address) => {
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: async () => location.origin + "/#send=" + address },
    });
  }, to(1));
  await first.getByRole("button", { name: "Paste" }).click();
  await expect(first.getByRole("alert")).toHaveCount(0);
  await expect(first.locator(".seal-address-chip")).toContainText(
    "Private SEAL address",
  );
  await first.getByRole("button", { name: "Change recipient" }).click();
  await expect(first.getByRole("textbox", { name: "Recipient 1" })).toHaveValue(
    "",
  );
  await first.getByRole("button", { name: "Paste" }).click();
  await form.getByRole("button", { name: "Add recipient" }).click();
  await form.getByRole("textbox", { name: "Recipient 3" }).fill(to(3));
  await form.getByRole("textbox", { name: "Amount 3" }).fill("4");
  await second.getByRole("button", { name: "Remove recipient 2" }).click();
  await expect(rows).toHaveCount(2);
  await expect(form.locator(".group-send-token")).toHaveText(["USDC", "USDC"]);
  await expect(form.getByRole("textbox", { name: "Amount 1" })).toHaveValue(
    "2.5",
  );
  await expect(form.getByRole("textbox", { name: "Amount 2" })).toHaveValue(
    "4",
  );
  await form.getByRole("button", { name: "Review 2 payments" }).click();
  await expect(row(page, 0)).toContainText("2.5 USDC");
  await expect(row(page, 1)).toContainText("4 USDC");
  await reviewed(page).getByRole("button", { name: "Edit payments" }).click();
  await expect(form.locator(".seal-address-chip")).toHaveCount(2);
  await expect(form.getByRole("textbox", { name: "Amount 1" })).toHaveValue(
    "2.5",
  );
});
