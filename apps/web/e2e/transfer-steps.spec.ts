import { expect, test, type Page, type Route } from "./fixtures/test";
import { openReview, PHONES } from "./fixtures/phone-reviews";
import mock from "../test-support/fork-deployment.ts";
import { testXWingKey } from "../test-support/xwing-key";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };

/**
 * A payment to a SEAL address after Confirm payment, step by step, as a swap's steps are shown:
 * the proof on this device, the relayer taking it, its transaction, the chain and delivery of its
 * message, or the funding wallet's own steps. The relayer is mocked here and drives each state
 * through the app's own relay, status reads and delivery check (fixtures/transfer-steps.tsx).
 * With SEAL_TRANSFER_STEPS_SHOTS=<dir>, each step is saved as a screenshot.
 */
const RELAYER = "https://intent.sealpool.app";
const HASH = `0x${"ab".repeat(32)}`;
const fixture = (query = "") => `/e2e/fixtures/transfer-steps.html${query}`;
const shotDir = process.env.SEAL_TRANSFER_STEPS_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shotDir)
    await page.screenshot({
      path: `${shotDir}/${name}.png`,
      animations: "disabled",
      fullPage: true,
    });
};

/** The mocked relayer: its info, a transfer quote, and the answers the test sets. */
interface Relayer {
  /** How `POST /relay/submit` answers: accepted (with a transaction or not), refused or down. */
  submit: "queued" | "broadcast" | "refused" | "down";
  /** What `GET /relay/status/{id}` answers; `down` fails the request. */
  status: Record<string, unknown> | "down";
  /** Whether `GET /memos/{hash}` holds the payment's message. */
  memo: boolean;
  submitted: number;
  statusReads: number;
  uploads: number;
}
async function relayer(page: Page, start: Partial<Relayer> = {}) {
  const state: Relayer = {
    submit: "queued",
    status: { state: "queued", executionState: "deferred" },
    memo: true,
    submitted: 0,
    statusReads: 0,
    uploads: 0,
    ...start,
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
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
    if (path === "/relay/quote")
      return route.fulfill({
        json: {
          ...transferQuote.body,
          ...common,
          feePosition: request.postDataJSON().feePosition,
          newRoot: Boolean(request.postDataJSON().newRoot),
          fee: "50000",
          deadline: String(Math.floor(Date.now() / 1000) + 600),
        },
      });
    if (path === "/relay/submit") {
      state.submitted++;
      if (state.submit === "down") return route.abort("connectionrefused");
      if (state.submit === "refused")
        return route.fulfill({
          status: 409,
          json: { error: "conflict", message: "The quote was already used" },
        });
      return route.fulfill({
        status: 202,
        json:
          state.submit === "broadcast"
            ? {
                state: "broadcast",
                executionState: "broadcast",
                transactionHash: HASH,
              }
            : { state: "queued", executionState: "deferred" },
      });
    }
    if (path.startsWith("/relay/status/")) {
      state.statusReads++;
      if (state.status === "down") return route.abort("connectionrefused");
      return route.fulfill({ json: state.status });
    }
    if (path.startsWith("/memos/")) {
      if (request.method() === "PUT") {
        state.uploads++;
        state.memo = true;
        return route.fulfill({
          status: 201,
          json: { memoHash: path.slice(7), backed: false },
        });
      }
      return state.memo
        ? route.fulfill({
            status: 200,
            contentType: "application/octet-stream",
            body: Buffer.alloc(1502, 7),
          })
        : route.fulfill({ status: 404, json: { error: "memo_not_found" } });
    }
    return route.fulfill({ status: 404 });
  });
  return state;
}

/** The relayer's status body at `stage`, with its revision. */
const status = (
  state: string,
  stage: string,
  revision: number,
  extra: Record<string, unknown> = {},
) => ({
  state,
  executionState: state,
  progress: {
    stage,
    revision,
    updatedAt: 1_800_000_000 + revision,
    attempt: 1,
    history: [{ stage, at: 1_800_000_000 + revision, revision }],
  },
  ...extra,
});

const dialog = (page: Page) => page.locator(".modal:visible");
/** Each step as "title|state|detail". */
const steps = (page: Page) =>
  dialog(page)
    .locator(".review-steps li")
    .evaluateAll((items) =>
      items.map((item) =>
        [
          item.querySelector("strong")?.firstChild?.textContent?.trim(),
          item.getAttribute("data-state"),
          item.querySelector("small")?.textContent?.trim() ?? "",
        ].join("|"),
      ),
    );
const action = (page: Page, name: string, ...args: unknown[]) =>
  page.evaluate(
    ([name, args]) =>
      (
        window as unknown as {
          __action: Record<string, (...a: unknown[]) => unknown>;
        }
      ).__action[name as string](...(args as unknown[])),
    [name, args] as const,
  );
const cancel = (page: Page) =>
  dialog(page).getByRole("button", { name: "Cancel proof generation" });

for (const viewport of [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 1000 },
] as const)
  test.describe(`on a ${viewport.name}`, () => {
    test.use({ viewport });

    test("a relayed payment shows the relayer's state at each step, to delivery", async ({
      page,
    }) => {
      const relay = await relayer(page);
      await page.goto(fixture());
      await expect(dialog(page)).toContainText("Payment terms");
      // The quote is in: the review read it before Confirm.
      await expect
        .poll(() => page.evaluate(() => typeof window.__action))
        .toBe("object");
      await action(page, "prove", "proving");
      await expect
        .poll(() => steps(page))
        .toEqual([
          expect.stringMatching(/^Generating proof\|running\|\d+% estimated$/),
          "Send to the relayer|waiting|",
          "Relayer sends the transaction|waiting|",
          "Confirm on chain|waiting|",
          "Deliver to the recipient|waiting|",
        ]);
      await expect(cancel(page)).toBeVisible();
      await shot(page, `${viewport.name}-1-proving`);

      await action(page, "proved");
      await action(page, "relay");
      // Accepted, no transaction yet: it waits in the relayer's queue, and nothing is cancelled.
      await expect
        .poll(() => steps(page))
        .toEqual([
          expect.stringMatching(
            /^Proof generated\|done\|Verified on this device · /,
          ),
          expect.stringMatching(
            /^Accepted by the relayer\|done\|intent\.sealpool\.app · /,
          ),
          expect.stringMatching(
            /^Relayer sending the transaction\|running\|In the relayer’s queue · /,
          ),
          "Confirm on chain|waiting|",
          "Deliver to the recipient|waiting|",
        ]);
      await expect(cancel(page)).toHaveCount(0);
      await expect(dialog(page)).toContainText(
        "Closing this page doesn’t stop it.",
      );
      expect(relay.submitted).toBe(1);
      await shot(page, `${viewport.name}-2-queued`);

      // The relayer waits for a reason it gives: the step says it.
      relay.status = status("queued", "deferred", 3, {
        reason: "insufficient_balance",
      });
      await expect
        .poll(() => steps(page).then((lines) => lines[2]))
        .toMatch(/The solver needs more ETH to pay gas\./);

      relay.status = status("broadcast", "broadcast", 4, {
        transactionHash: HASH,
      });
      await expect
        .poll(() => steps(page))
        .toEqual([
          expect.stringMatching(/^Proof generated\|done\|/),
          expect.stringMatching(/^Accepted by the relayer\|done\|/),
          expect.stringMatching(
            /^Transaction sent\|done\|0xabababab…abababab · /,
          ),
          expect.stringMatching(
            /^Waiting for confirmation\|running\|Transaction 0xabababab…abababab · /,
          ),
          "Deliver to the recipient|waiting|",
        ]);
      const link = dialog(page).getByRole("link", { name: /0xabababab/ });
      await expect(link).toHaveAttribute(
        "href",
        `https://sepolia.etherscan.io/tx/${HASH}`,
      );
      await shot(page, `${viewport.name}-3-broadcast`);

      relay.status = status("broadcast", "confirming", 5, {
        transactionHash: HASH,
      });
      await expect
        .poll(() => steps(page).then((lines) => lines[3]))
        .toMatch(/Included in a block · checking it on chain/);

      const reads = relay.statusReads;
      await action(page, "landed");
      await expect
        .poll(() => steps(page))
        .toEqual([
          expect.stringMatching(/^Proof generated\|done\|/),
          expect.stringMatching(/^Accepted by the relayer\|done\|/),
          expect.stringMatching(/^Transaction sent\|done\|/),
          expect.stringMatching(/^Confirmed on chain\|done\|/),
          expect.stringMatching(
            /^Delivered to the recipient\|done\|The relayer holds its message for them · /,
          ),
        ]);
      expect(relay.uploads).toBe(0);
      await expect(dialog(page)).not.toContainText(
        "Closing this page doesn’t stop it.",
      );
      await shot(page, `${viewport.name}-4-delivered`);
      // Done: the relayer's status is no longer read.
      await page.waitForTimeout(2_500);
      expect(relay.statusReads - reads).toBeLessThanOrEqual(1);
    });

    test("a relayer that can't be reached stops the relayer step and offers the wallet", async ({
      page,
    }) => {
      const relay = await relayer(page, { submit: "down" });
      await page.goto(fixture());
      await expect
        .poll(() => page.evaluate(() => typeof window.__action))
        .toBe("object");
      await action(page, "prove", "proving");
      await action(page, "proved");
      await action(page, "relay");
      const panel = page.getByRole("dialog", { name: "Request status" });
      await expect(panel).toBeVisible();
      await expect
        .poll(() => steps(page))
        .toEqual([
          expect.stringMatching(/^Proof generated\|done\|/),
          "Sending to the relayer|failed|The relayer is temporarily down",
          "Relayer sends the transaction|waiting|",
          "Confirm on chain|waiting|",
          "Deliver to the recipient|waiting|",
        ]);
      await expect(
        panel.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
      await expect(
        panel.getByRole("button", {
          name: "Connect a wallet to send it yourself",
        }),
      ).toBeVisible();
      await expect(cancel(page)).toHaveCount(0);
      expect(relay.submitted).toBe(1);
      await shot(page, `${viewport.name}-5-relayer-down`);
    });

    test("a relayer that goes quiet mid-flow is said, and its refusal stops the step", async ({
      page,
    }) => {
      const relay = await relayer(page, { submit: "broadcast" });
      await page.goto(fixture());
      await expect
        .poll(() => page.evaluate(() => typeof window.__action))
        .toBe("object");
      await action(page, "prove", "proving");
      await action(page, "proved");
      relay.status = "down";
      await action(page, "relay");
      // It answered with the transaction, then stopped answering: the chain is still followed.
      await expect
        .poll(() => steps(page).then((lines) => lines[3]))
        .toMatch(
          /^Waiting for confirmation\|running\|The relayer couldn’t be reached just now\. SEAL keeps checking the chain\./,
        );
      await shot(page, `${viewport.name}-6-relayer-quiet`);
      relay.status = status("rejected", "rejected", 6, {
        reason: "transaction_reverted",
        transactionHash: HASH,
      });
      await expect
        .poll(() => steps(page).then((lines) => lines[3]))
        .toBe(
          "Waiting for confirmation|failed|The transaction failed on-chain. Refresh your account before trying again.",
        );
      await shot(page, `${viewport.name}-7-reverted`);
    });
  });

test("a refusal keeps the relayer's reason on the relayer step", async ({
  page,
}) => {
  await relayer(page, { submit: "refused" });
  await page.goto(fixture());
  await expect
    .poll(() => page.evaluate(() => typeof window.__action))
    .toBe("object");
  await action(page, "prove", "proving");
  await action(page, "proved");
  await action(page, "relay");
  await expect
    .poll(() => steps(page).then((lines) => lines[1]))
    .toBe("Sending to the relayer|failed|The quote was already used");
});

test("a payment whose message the relayer didn't keep is uploaded from this device", async ({
  page,
}) => {
  const relay = await relayer(page, { submit: "broadcast", memo: false });
  await page.goto(fixture());
  await expect
    .poll(() => page.evaluate(() => typeof window.__action))
    .toBe("object");
  await action(page, "prove", "proving");
  await action(page, "proved");
  await action(page, "relay");
  await action(page, "landed");
  await expect
    .poll(() => steps(page).then((lines) => lines[4]))
    .toMatch(
      /^Delivered to the recipient\|done\|Its message was uploaded from this device/,
    );
  expect(relay.uploads).toBe(1);
});

test("a payment link, a withdrawal or a claim ends at the chain's confirmation", async ({
  page,
}) => {
  await relayer(page, { submit: "broadcast" });
  await page.goto(fixture("?delivery=0"));
  await expect
    .poll(() => page.evaluate(() => typeof window.__action))
    .toBe("object");
  await action(page, "prove", "proving");
  await action(page, "proved");
  await action(page, "relay");
  await action(page, "landed");
  await expect
    .poll(() => steps(page))
    .toEqual([
      expect.stringMatching(/^Proof generated\|done\|/),
      expect.stringMatching(/^Accepted by the relayer\|done\|/),
      expect.stringMatching(/^Transaction sent\|done\|/),
      expect.stringMatching(/^Confirmed on chain\|done\|/),
    ]);
});

test("in the app, Confirm transfer shows the steps, and only the running proof can be cancelled", async ({
  page,
  context,
}) => {
  // The prover never loads: the action stays at its proof.
  await page.route("**/prover.js*", () => {});
  const review = await openReview(page, context, "transfer", PHONES[0]);
  const recipientCheck = review.getByRole("checkbox", { name: /^I checked/ });
  if (await recipientCheck.count()) await recipientCheck.check();
  await review.getByRole("button", { name: "Confirm transfer" }).click();
  const progress = page.getByRole("region", { name: "Transaction progress" });
  await expect(progress).toBeVisible();
  const items = progress
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  // Relayed, as the test pool's relayer serves transfers.
  await expect(items).toHaveText([
    /^Generating proof, in progress/,
    /^2Send to the relayer, waiting$/,
    /^3Relayer sends the transaction, waiting$/,
    /^4Confirm on chain, waiting$/,
    /^5Deliver to the recipient, waiting$/,
  ]);
  await expect(
    progress.getByRole("button", { name: "Cancel proof generation" }),
  ).toBeVisible();
  await shot(page, "phone-0-app-proving");
});

for (const viewport of [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 1000 },
] as const)
  test(`a payment from the funding wallet lists its signature, the chain and the balance (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(fixture("?method=wallet"));
    await expect
      .poll(() => page.evaluate(() => typeof window.__action))
      .toBe("object");
    await action(page, "prove", "proving");
    await action(page, "proved");
    await action(page, "sign");
    await expect
      .poll(() => steps(page))
      .toEqual([
        expect.stringMatching(/^Proof generated\|done\|/),
        expect.stringMatching(/^Confirm in your wallet\|running\|/),
        "Confirm on chain|waiting|",
        "Update your private balance|waiting|",
      ]);
    await expect(cancel(page)).toHaveCount(0);
    await shot(page, `${viewport.name}-8-wallet-sign`);
    await action(page, "sent");
    await expect
      .poll(() => steps(page).then((lines) => lines.slice(1, 3)))
      .toEqual([
        expect.stringMatching(/^Signed in your wallet\|done\|/),
        expect.stringMatching(/^Waiting for confirmation\|running\|/),
      ]);
    await expect(dialog(page)).toContainText(
      "Closing this page doesn’t stop it.",
    );
    await shot(page, `${viewport.name}-9-wallet-confirming`);
    await action(page, "synced");
    await action(page, "landed");
    await expect
      .poll(() => steps(page))
      .toEqual([
        expect.stringMatching(/^Proof generated\|done\|/),
        expect.stringMatching(/^Signed in your wallet\|done\|/),
        expect.stringMatching(/^Confirmed on chain\|done\|/),
        expect.stringMatching(/^Private balance updated\|done\|/),
      ]);
  });
