import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { unlockAccount } from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { installPool, rpcUrl, type PoolConfig } from "./fixtures/seal-pool";
import type { ResumeOrder } from "./fixtures/order-resume-account";
import { testXWingKey } from "../test-support/xwing-key";

/**
 * An order whose proof was saved but whose publication a reload cut off: the account sends it to
 * the order hub again when it opens, once (a hub that lists it already answers with the same
 * receipt). One the hub refuses reads "Not sent", with Send and Cancel. One the hub can't be asked
 * about says nothing new: it may well be listed.
 */

const KEY = testXWingKey("4a");
const deployment = {
  ...mock,
  relayerUrl: "https://relayer.order-resume.test",
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;
const adapter = mock.walletDeployment.intents;

type Hub = "accepts" | "refuses" | "offline";

/** A stand-in relayer with an order hub: an empty book, and publications as `mode` says. */
async function orderHub(
  page: Page,
  state: { mode: Hub },
  orders: ResumeOrder[],
) {
  const posted: string[] = [];
  const listed = new Set([orders[1].id]);
  await page.route(`${deployment.relayerUrl}/**`, (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (state.mode === "offline") return route.abort();
    if (pathname === "/relay/info")
      return route.fulfill({
        json: {
          transport: "private-queue",
          mode: "test-subsidy",
          chainId: String(mock.chainId),
          pool: mock.pool,
          submissionKey: KEY,
          operations: ["order"],
          intentAdapter: adapter,
        },
      });
    if (pathname === "/relay/intents" && request.method() === "GET") {
      const after = Number(
        new URL(request.url()).searchParams.get("after") ?? 0,
      );
      const intents = orders
        .filter((order) => listed.has(order.id))
        .map((order, index) => ({
          sequence: String(index + 1),
          id: order.id,
          expiresAt: order.expiresAt,
          intent: order.wire,
        }));
      return route.fulfill({
        json: {
          chainId: String(mock.chainId),
          adapter: mock.sealPool!.intentAdapter,
          intents: intents.slice(after),
          next: String(intents.length),
        },
      });
    }
    if (pathname === "/relay/intents" && request.method() === "POST") {
      const nonce = String(request.postDataJSON().terms.nonce).toLowerCase();
      posted.push(nonce);
      const order = orders.find((item) => item.nonce.toLowerCase() === nonce);
      if (state.mode === "refuses" || !order)
        return route.fulfill({
          status: 409,
          json: { error: "inputs_reserved" },
        });
      listed.add(order.id);
      return route.fulfill({
        json: { id: order.hubId, status: "open", expiresAt: order.expiresAt },
      });
    }
    return route.fulfill({ status: 404, json: { error: "not_found" } });
  });
  return posted;
}

async function setUp(page: Page) {
  await installPool(page, deployment);
  const now = Math.floor(Date.now() / 1000);
  return page.evaluate(
    async ({ config, now }) => {
      const path = "/e2e/fixtures/order-resume-account.ts";
      const { orderResumeAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return orderResumeAccountFixture(config, now) as Promise<{
        cutOff: ResumeOrder;
        listed: ResumeOrder;
      }>;
    },
    { config: { ...deployment, rpcUrl }, now },
  );
}

const openOrders = async (page: Page) => {
  const panel = page.locator(".overview-orders .orders-panel");
  await panel.getByRole("tab", { name: /^Open orders/ }).click();
  return panel.locator(".orders-table tbody tr");
};

test("a cut-off order is sent again when the account opens, once, and the next load leaves it", async ({
  page,
}) => {
  const state = { mode: "accepts" as Hub };
  const orders = await setUp(page);
  const posted = await orderHub(page, state, [orders.cutOff, orders.listed]);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  // Only the order no hub accepted is sent; the published one isn't sent again.
  await expect
    .poll(() => posted, { timeout: 30_000 })
    .toEqual([orders.cutOff.nonce.toLowerCase()]);
  const rows = await openOrders(page);
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Not sent" })).toHaveCount(0);
  await expect(rows.getByRole("button", { name: "Send" })).toHaveCount(0);

  // Marked in the account file: a reload sends nothing.
  posted.length = 0;
  await page.reload();
  // The tab keeps the account open across a reload.
  await expect(await openOrders(page)).toHaveCount(2);
  await page.waitForTimeout(3_000);
  expect(posted).toEqual([]);
});

test("an order the hub refuses reads Not sent, with Send and Cancel; Send lists it", async ({
  page,
}) => {
  const state = { mode: "refuses" as Hub };
  const orders = await setUp(page);
  const posted = await orderHub(page, state, [orders.cutOff, orders.listed]);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const rows = await openOrders(page);
  const unsent = rows.filter({ hasText: "Not sent" });
  await expect(unsent).toHaveCount(1, { timeout: 30_000 });
  await expect(unsent.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(unsent.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect(unsent.getByRole("button", { name: "Send" })).toHaveAttribute(
    "title",
    /the order hub never received it/,
  );
  // The published order is open as before, with Cancel only.
  const open = rows.filter({ hasNotText: "Not sent" });
  await expect(open).toHaveCount(1);
  await expect(open.getByRole("button", { name: "Send" })).toHaveCount(0);
  expect(posted).toEqual([orders.cutOff.nonce.toLowerCase()]);

  // The hub takes it now.
  state.mode = "accepts";
  await unsent.getByRole("button", { name: "Send" }).click();
  await expect(rows.filter({ hasText: "Not sent" })).toHaveCount(0);
  await expect(rows.getByRole("button", { name: "Send" })).toHaveCount(0);
  await expect(rows).toHaveCount(2);
});

test("with the hub unreachable, an unmarked order says nothing new", async ({
  page,
}) => {
  const state = { mode: "offline" as Hub };
  const orders = await setUp(page);
  await orderHub(page, state, [orders.cutOff, orders.listed]);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const rows = await openOrders(page);
  await expect(rows).toHaveCount(2);
  await page.waitForTimeout(3_000);
  await expect(rows.filter({ hasText: "Not sent" })).toHaveCount(0);
});
