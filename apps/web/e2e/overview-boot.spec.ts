import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import {
  accountCatalog,
  emptySealPool,
  installPool,
  rpcUrl,
  type PoolConfig,
} from "./fixtures/seal-pool";
import { fundedSealPool } from "./fixtures/funded-pool";
import {
  lockAccount,
  lockedAccount,
  openPage,
  unlockAccount,
} from "./fixtures/account-setup";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { testXWingKey } from "../test-support/xwing-key";

/**
 * A reload of an unlocked account: the boot screen ("Entering the private pool…") stays until the
 * Overview can paint its balance, orders and assets together. Account reminders live
 * in the bell. The all-clear and syncing states must never displace the balance.
 * Saved figures are enough for that; a chain that doesn't answer only
 * holds it for the bound (BOOT_HOLD_MS, 2 s after the account opens), then each section shows its
 * own loading state.
 */

/** With an intent service, so the Overview lists open orders. */
const deployment = {
  ...mock,
  relayerUrl: "https://intent.sealpool.app",
  relayerTransport: "private-queue",
  relayerSubmissionKey: testXWingKey("49"),
} as unknown as PoolConfig;
/** boot-hold.ts */
const BOOT_HOLD_MS = 2_000;

interface Frame {
  t: number;
  boot: boolean;
  progress: boolean;
  cover: boolean;
  balance: string | null;
  layout: Record<string, { width: number; height: number; top: number } | null>;
  signup: boolean;
  badge: boolean;
  sideCard: boolean;
  orders: string | null;
  positions: string | null;
}

/** Every frame from the page's first paint in which something changed, and when the account
 * opened (it names itself as this network's last opened account). */
async function watchFrames(page: Page) {
  await page.addInitScript(() => {
    const record = window as unknown as { frames: Frame[]; opened?: number };
    record.frames = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith("seal:active-account:") && record.opened === undefined)
        record.opened = performance.now();
      return setItem.call(this, key, value);
    };
    const shown = (element: Element | null | undefined) =>
      !!element &&
      element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
    const bounds = (element: Element | null | undefined) => {
      if (!element) return null;
      const { width, height, top } = element.getBoundingClientRect();
      return { width, height, top };
    };
    let last = "";
    const sample = () => {
      const balance = document.querySelector(".overview-top .balance-card");
      const sideCard = document.querySelector(
        ".overview-top .peace-card, .locked-account-card",
      );
      const orders = document.querySelector(".overview-orders .orders-panel");
      const positions = document.querySelector(".overview-assets");
      const figure = balance?.querySelector('[data-testid="private-balance"]');
      const frame: Omit<Frame, "t"> = {
        boot: [...document.querySelectorAll(".boot-screen")].some(shown),
        progress: [...document.querySelectorAll(".boot-progress")].some(shown),
        cover: !!document.querySelector(".boot-cover"),
        balance: shown(balance)
          ? shown(figure)
            ? figure!.textContent!.trim().slice(0, 6)
            : shown(balance!.querySelector(".balance-skeleton"))
              ? "loading"
              : "other"
          : null,
        layout: shown(balance)
          ? {
              card: bounds(balance),
              waves: bounds(balance?.querySelector(".balance-flow")),
              amount: bounds(balance?.querySelector(".balance-figure")),
              summary: bounds(
                balance?.querySelector(
                  ".balance-summary, .balance-card-bottom",
                ),
              ),
              ...(matchMedia("(max-width: 760px)").matches
                ? {
                    actions: bounds(
                      document.querySelector(".overview-top .quick-actions"),
                    ),
                  }
                : {
                    status: bounds(balance?.querySelector(".earning-status")),
                    orders: bounds(orders),
                  }),
            }
          : {},
        signup: shown(document.querySelector(".account-signup")),
        badge: shown(document.querySelector('[data-testid="balance-sync"]')),
        sideCard: shown(sideCard),
        orders: shown(orders)
          ? orders!.getAttribute("aria-busy") === "true"
            ? "loading"
            : (orders!.querySelector(".orders-empty strong")?.textContent ??
              "rows")
          : null,
        positions: shown(positions)
          ? positions!.querySelector('[aria-busy="true"]')
            ? "loading"
            : [...positions!.querySelectorAll('[data-testid^="asset-"]')]
                .length + " rows"
          : null,
      };
      const key = JSON.stringify(frame);
      if (key !== last) {
        last = key;
        record.frames.push({ t: Math.round(performance.now()), ...frame });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  return () =>
    page.evaluate(() => {
      const { frames, opened } = window as unknown as {
        frames: Frame[];
        opened?: number;
      };
      return { frames, opened };
    });
}

/** The Overview's main sections: shown in a frame, all of them or none. */
function sectionsTogether(frames: Frame[]) {
  const sections = (frame: Frame) =>
    [frame.balance, frame.orders, frame.positions].filter(
      (section) => section !== null,
    ).length;
  expect(
    frames.filter((frame) => sections(frame) > 0 && sections(frame) < 3),
    "a frame shows some of the Overview's sections without the others",
  ).toEqual([]);
  const first = frames.findIndex((frame) => sections(frame) === 3);
  expect(first, "the Overview never appeared").toBeGreaterThan(0);
  // The boot screen until then, without a gap once it showed, and gone in that same frame.
  const boot = frames.findIndex((frame) => frame.boot);
  expect(boot).toBeGreaterThanOrEqual(0);
  expect(boot).toBeLessThan(first);
  expect(frames.slice(boot, first).every((frame) => frame.boot)).toBe(true);
  expect(frames[first].boot).toBe(false);
  // No all-clear or syncing panel should move the full-width balance after paint.
  expect(frames.slice(first).some((frame) => frame.sideCard)).toBe(false);
  // And none of them goes away again.
  expect(frames.slice(first).every((frame) => sections(frame) === 3)).toBe(
    true,
  );
  return frames[first];
}

/** An unlocked account holding 25 USDC in Aave, synced once: its balance and the pool's notes are
 * saved. Valuing it reads the Aave position's totals, which the chain can hold back. */
async function syncedAccount(page: Page) {
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "aave",
  )!;
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await page.route(`${deployment.relayerUrl}/**`, (route) =>
    route.fulfill({ status: 503, json: { error: "Offline fixture" } }),
  );
  await installPool(page, deployment);
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000000000");
    },
    { config: { ...deployment, rpcUrl }, position: usdc.id },
  );
  const chain = await fundedSealPool(page, deployment, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  await expect(page.getByTestId("balance-sync")).toHaveCount(0);
  // Reminders belong to the toolbar even when there is nothing to act on.
  await expect(page.locator(".notifications-button")).toBeVisible();
  await expect(page.locator(".overview-top .peace-card h2")).toHaveText(
    "You’re all caught up.",
  );
  await expect(page.locator(".overview-top .peace-card")).toBeHidden();
  return chain;
}

test("slow settings and wallet code show one uninterrupted boot screen", async ({
  page,
}) => {
  const read = await watchFrames(page);
  await emptySealPool(page, mock);
  await page.route(accountCatalog, async (route) => {
    // The first loader is already visible when the wallet starts importing.
    await page.locator(".boot-progress").waitFor();
    await route.fulfill({ json: { ...mock, rpcUrl, rpcFallbacks: [] } });
  });
  await page.route(
    /\/PositionApp(?:\.tsx|-[\w-]+\.js)(?:\?|$)/,
    async (route) => {
      // Keep the import pending past the loading indicator's 300 ms grace period.
      await new Promise((resolve) => setTimeout(resolve, 600));
      await route.continue();
    },
  );
  await page.goto("/");
  await expect(page.locator(".account-signup")).toBeVisible();
  await expect
    .poll(async () => (await read()).frames.at(-1)?.signup)
    .toBeTruthy();
  const { frames } = await read();
  const start = frames.findIndex((frame) => frame.progress);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = frames.findIndex((frame) => frame.signup);
  expect(frames.slice(start, end).filter((frame) => !frame.progress)).toEqual(
    [],
  );
  expect(frames.slice(end).some((frame) => frame.progress)).toBe(false);
});

test("a reload keeps the boot screen until the Overview's sections paint together, from saved figures", async ({
  page,
}) => {
  const chain = await syncedAccount(page);
  const frames = await watchFrames(page);
  // The chain's logs and vault totals don't answer: only saved figures can show.
  chain.hold();
  await page.reload();
  await expect(page.locator(".overview-top .balance-card")).toBeVisible();
  const shown = sectionsTogether((await frames()).frames);
  // All of them as saved, at once; the sync still runs, and the badge beside the balance says so.
  expect(shown).toMatchObject({
    balance: "$25.00",
    badge: true,
    sideCard: false,
    orders: "No open orders",
    positions: "1 rows",
  });
  // The saved figures can show before the sync's first read goes out.
  await expect.poll(() => chain.held()).toContain("eth_getLogs");
  await expect(page.getByTestId("balance-sync")).toHaveText("Syncing");
  await expect(page.locator(".boot-cover")).toHaveCount(0);
  chain.release();
  await expect(page.getByTestId("balance-sync")).toHaveCount(0);
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  sectionsTogether((await frames()).frames);
  // The privacy figures, counted from the saved and synced logs, are on Activity.
  await openPage(page, "Activity");
  await expect(
    page.getByTestId("privacy-summary").getByRole("heading"),
  ).toHaveText("Hidden among 1 note.");

  // Locked, there is no account to wait for: the boot screen holds only while this device's
  // accounts are read (boot-hold.ts), then the page shows as it is and is never covered again.
  await lockAccount(page);
  await page.reload();
  await expect(lockedAccount(page)).toBeVisible();
  await expect(page.locator(".boot-cover")).toHaveCount(0);
  const locked = (await frames()).frames;
  const shownAt = locked.findIndex(
    (frame) => !frame.cover && (frame.balance !== null || frame.sideCard),
  );
  expect(shownAt).toBeGreaterThanOrEqual(0);
  expect(locked.slice(shownAt).some((frame) => frame.cover)).toBe(false);
});

test("with nothing saved to show, the Overview appears by the bound, each section loading or as saved", async ({
  page,
}) => {
  const chain = await syncedAccount(page);
  await forgetRates(page);
  const frames = await watchFrames(page);
  chain.hold();
  await page.reload();
  // Loading the wallet and opening storage precede the hold. Wait for the
  // recorded frame so the assertion below measures the interval the user sees.
  await expect.poll(async () => (await frames()).opened).toBeDefined();
  await expect
    .poll(async () => (await frames()).frames.at(-1)?.balance)
    .toBe("loading");
  const { frames: seen, opened } = await frames();
  const shown = sectionsTogether(seen);
  // The bound, from when the account opened: not sooner, and never waiting for the chain, which
  // still holds the vault totals the balance needs.
  expect(opened).toBeDefined();
  expect(shown.t - opened!).toBeGreaterThanOrEqual(BOOT_HOLD_MS - 100);
  expect(shown.t - opened!).toBeLessThan(BOOT_HOLD_MS + 1_000);
  expect(chain.held()).toContain("eth_call");
  // Each section that needs the chain in its own loading state, in place. The open account's
  // orders show from its account file at once (none here), and the sync updates them in place.
  expect(shown).toMatchObject({
    balance: "loading",
    badge: true,
    sideCard: false,
    orders: "No open orders",
    positions: "loading",
  });
  chain.release();
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  // The account reaches the all-clear state without moving the balance.
  await expect(page.locator(".overview-top .peace-card h2")).toHaveText(
    "You’re all caught up.",
  );
  await expect(page.locator(".overview-top .peace-card")).toBeHidden();
  await expect(page.locator(".overview-orders .orders-empty")).toContainText(
    "No open orders",
  );
  await expect(page.getByTestId("asset-USDC")).toContainText("$25.00");
  sectionsTogether((await frames()).frames);
});

async function forgetRates(page: Page) {
  // Nothing saved to value the balance with: it needs the vault totals the chain holds back.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("seal:account-rates:")) localStorage.removeItem(key);
  });
}

for (const width of [320, 390, 440, 1024, 1440, 1582])
  test(`the ${width <= 760 ? "phone" : "desktop"} balance, waves and sections below stay in place through every sync frame at ${width}px`, async ({
    page,
  }) => {
    const chain = await syncedAccount(page);
    const read = await watchFrames(page);
    await page.setViewportSize({ width, height: 844 });
    await forgetRates(page);
    const card = page.locator(".overview-top > .balance-card");
    let layout: Frame["layout"] | undefined;
    for (const initial of ["loading", "$25.00"]) {
      chain.hold();
      await page.reload();
      await expect(card.getByTestId("balance-sync")).toBeVisible();
      await expect
        .poll(async () => (await read()).frames.at(-1)?.balance)
        .toBe(initial);
      await expect(
        card.locator(".balance-summary, .balance-card-bottom"),
      ).toBeVisible();
      chain.release();
      await expect(card.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
      await expect
        .poll(async () => (await read()).frames.at(-1)?.badge)
        .toBe(false);
      const visible = (await read()).frames.filter((frame) => frame.balance);
      layout ??= visible[0].layout;
      expect(Object.values(layout)).not.toContain(null);
      for (const frame of visible)
        expect(frame.layout, `balance at ${frame.t} ms`).toEqual(layout);
    }
  });
