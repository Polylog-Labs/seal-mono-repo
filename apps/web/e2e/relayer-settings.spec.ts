import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { servePool, type PoolConfig } from "./fixtures/seal-pool";
import { testXWingKey } from "../test-support/xwing-key";

const DEFAULT = "https://intent.sealpool.app";
const CUSTOM = "https://relay.example.test";
const PINNED = testXWingKey("49");
const CUSTOM_KEY = testXWingKey("cd");
/** The mock pool with a production-style relayer: a pinned key, no discovery. */
const deployment = {
  ...mock,
  relayerUrl: DEFAULT,
  relayerTransport: "private-queue",
  relayerSubmissionKey: PINNED,
} as unknown as PoolConfig;
const info = (submissionKey: string, pool = mock.pool) => ({
  // The stack an intent hub of this pool serves (intent-directory.ts servesIntentBook).
  stack: "hash-based",
  transport: "private-queue",
  mode: "test-subsidy",
  chainId: String(mock.chainId),
  pool,
  submissionKey,
  operations: ["transfer", "withdraw", "order"],
});

async function loadSettings(page: Page) {
  // Open the wallet directly. A visit to / starts signup and can race the
  // settings navigation in WebKit.
  await servePool(page, deployment);
  await page.goto("/?page=settings");
}

async function advanced(page: Page) {
  await page.locator("details.advanced-settings > summary").click();
  return page.getByRole("region", { name: "Relayer", exact: true });
}

test("Settings links to both dashboards without opening Advanced or leaving the wallet", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(`${DEFAULT}/**`, (route) =>
    route.fulfill({ json: info(PINNED) }),
  );
  await loadSettings(page);
  const picker = page.getByRole("combobox", { name: "Jump to section" });
  await picker.selectOption({ label: "Relayer status" });
  const relay = page.getByRole("region", {
    name: "Relayer status",
    exact: true,
  });
  await expect(relay.getByRole("heading")).toBeFocused();
  await expect(relay.getByRole("status")).toHaveText("Reachable");
  await expect(relay).toContainText("Default relayer · intent.sealpool.app");
  await expect(page.locator("details.advanced-settings")).not.toHaveAttribute(
    "open",
    "",
  );
  const pool = page.getByRole("region", { name: "Protocol fees" });
  for (const [section, name, href] of [
    [pool, "View pool", "/stats"],
    [relay, "Relayer dashboard", "/relayer"],
  ] as const) {
    const link = section.getByRole("link", { name });
    await expect(link).toHaveAttribute("href", href);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noreferrer");
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
});

test("a custom relayer is tested, saved, discovered with its own key, and reset", async ({
  page,
}) => {
  const hits = { default: 0, custom: 0 };
  let customPool = "0x" + "ab".repeat(20);
  await page.route(`${DEFAULT}/**`, (route) => {
    hits.default++;
    return route.fulfill({ json: info(PINNED) });
  });
  await page.route(`${CUSTOM}/**`, (route) => {
    hits.custom++;
    expect(new URL(route.request().url()).pathname).toBe("/relay/info");
    return route.fulfill({ json: info(CUSTOM_KEY, customPool) });
  });
  await loadSettings(page);
  let panel = await advanced(page);
  await expect(panel).toContainText("Default relayer · intent.sealpool.app");
  await expect(panel.getByRole("status").first()).toContainText("Reachable");
  expect(hits.custom).toBe(0);

  const input = panel.getByLabel("Relayer URL", { exact: true });
  const check = panel.getByRole("button", { name: "Test relayer" });
  const save = panel.getByRole("button", { name: "Save and reload" });
  // Validation is inline and nothing is contacted for a refused address.
  await input.fill("http://relay.example.test");
  await check.click();
  await expect(panel.getByRole("alert")).toContainText("Use HTTPS");
  await input.fill(`${CUSTOM}/relay`);
  await check.click();
  await expect(panel.getByRole("alert")).toContainText("no path");
  expect(hits.custom).toBe(0);
  await expect(save).toBeDisabled();
  // A relayer for another pool is refused before it can be saved.
  await input.fill(CUSTOM);
  await check.click();
  await expect(panel.getByRole("alert")).toContainText(
    "different SEAL deployment",
  );
  await expect(save).toBeDisabled();
  customPool = mock.pool;
  await check.click();
  await expect(panel.getByRole("status").last()).toContainText("Connected");
  await expect(panel).toContainText("sees your requests");
  await expect(panel).toContainText("pinned key");

  hits.default = 0;
  hits.custom = 0;
  await Promise.all([page.waitForEvent("load"), save.click()]);
  panel = await advanced(page);
  await expect(panel).toContainText("Custom relayer · relay.example.test");
  await expect(
    page.getByRole("region", { name: "Relayer status", exact: true }),
  ).toContainText("Custom relayer · relay.example.test");
  // Discovered from the custom relayer: its key matches, so it is reachable.
  // Kept with the default relayer's pinned key it would say "Reload needed".
  await expect(panel.getByRole("status").first()).toContainText("Reachable");
  expect(hits.custom).toBeGreaterThan(0);
  expect(hits.default).toBe(0);
  expect(
    await page.evaluate(
      (key) => localStorage.getItem(key),
      `seal:relayer:v1:${mock.chainId}:${mock.pool.toLowerCase()}`,
    ),
  ).toBe(CUSTOM);

  await Promise.all([
    page.waitForEvent("load"),
    panel.getByRole("button", { name: "Reset to default" }).click(),
  ]);
  panel = await advanced(page);
  await expect(panel).toContainText("Default relayer · intent.sealpool.app");
  await expect(
    panel.getByRole("button", { name: "Reset to default" }),
  ).toHaveCount(0);
});

test("relayer settings fit a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(`${DEFAULT}/**`, (route) =>
    route.fulfill({ json: info(PINNED) }),
  );
  await loadSettings(page);
  const panel = await advanced(page);
  await expect(panel.getByLabel("Relayer URL", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});

test("more relayers are checked, added, kept and removed", async ({ page }) => {
  const EXTRA = "https://extra.example.test";
  await page.route(`${DEFAULT}/**`, (route) =>
    route.fulfill({ json: info(PINNED) }),
  );
  await page.route(`${EXTRA}/**`, (route) => {
    expect(new URL(route.request().url()).pathname).toBe("/relay/info");
    return route.fulfill({ json: info(CUSTOM_KEY) });
  });
  await loadSettings(page);
  await advanced(page);
  let list = page.getByRole("region", { name: "Relayers", exact: true });
  await expect(list.locator(".relayer-rows li")).toHaveCount(1);
  await expect(list).toContainText("intent.sealpool.app");
  await expect(list.getByRole("status").first()).toContainText("Ready");
  const input = list.getByLabel("Add a relayer", { exact: true });
  const add = list.getByRole("button", { name: "Check and add" });
  await input.fill("http://extra.example.test");
  await add.click();
  await expect(list.getByRole("alert")).toContainText("Use HTTPS");
  await input.fill(EXTRA);
  await add.click();
  await expect(list).toContainText("Added extra.example.test.");
  await expect(list.locator(".relayer-rows li")).toHaveCount(2);
  await expect(list.locator(".relayer-rows li").last()).toContainText(
    "Added by you",
  );
  await expect(list.getByRole("status").last()).toContainText("Ready");
  expect(
    await page.evaluate(
      (key) => localStorage.getItem(key),
      `seal:relayers:v1:${mock.chainId}:${mock.pool.toLowerCase()}`,
    ),
  ).toBe(JSON.stringify([EXTRA]));
  // Kept across reloads, beside the default relayer it doesn't replace.
  await page.reload();
  await advanced(page);
  list = page.getByRole("region", { name: "Relayers", exact: true });
  await expect(list.locator(".relayer-rows li")).toHaveCount(2);
  await expect(
    page.getByRole("region", { name: "Relayer", exact: true }),
  ).toContainText("Default relayer · intent.sealpool.app");
  await list.getByRole("button", { name: "Remove extra.example.test" }).click();
  await expect(list.locator(".relayer-rows li")).toHaveCount(1);
  await expect(list).toContainText("Removed extra.example.test.");
});

// At 1021px and above the sidebar replaces the desktop More menu.
for (const width of [1020, 390]) {
  test(`More opens the relayer directory at ${width}px, including a cached peer after an outage`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const peer = "https://peer.example.test";
    let offline = false;
    await page.route(peer + "/**", (route) =>
      route.fulfill({
        json: {
          ...info(CUSTOM_KEY),
          intentAdapter: mock.walletDeployment.intents,
          pricing: { serviceMarkupBps: 0 },
          book: { open: 2 },
        },
      }),
    );
    await page.route(`${DEFAULT}/**`, (route) =>
      offline
        ? route.abort()
        : route.fulfill({
            json: {
              ...info(PINNED),
              intentAdapter: mock.walletDeployment.intents,
              intentPeers: [peer, peer],
              pricing: { serviceMarkupBps: 1050 },
              book: { open: 7 },
              solver: {
                contract: "0x" + "ab".repeat(20),
                address: "0x" + "cd".repeat(20),
              },
            },
          }),
    );
    await loadSettings(page);
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage).some((k) =>
            k.startsWith("seal:intent-peers:"),
          ),
        ),
      )
      .toBe(true);
    const nav =
      width < 761
        ? page.getByRole("navigation", { name: "Mobile navigation" })
        : page.getByRole("banner");
    await nav.getByRole("button", { name: "More", exact: true }).click();
    const menu = page.getByRole("navigation", { name: "More pages" });
    const labels = await menu
      .getByRole("button")
      .evaluateAll((buttons) =>
        buttons.map(
          (b) => b.getAttribute("aria-label") || b.textContent?.trim() || "",
        ),
      );
    // Alphabetical, so the grid reads left to right, then top to bottom.
    expect(labels).toEqual(
      [...labels].sort((a, b) => a.localeCompare(b, "en")),
    );
    expect(labels).toEqual(
      expect.arrayContaining(["Proof of funds", "Gas", "Relayers", "Status"]),
    );
    if (width === 1020) {
      const cells = await menu.getByRole("button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const { x, y } = button.getBoundingClientRect();
          return { x: Math.round(x), y: Math.round(y) };
        }),
      );
      // Two columns, filled row by row.
      for (let at = 1; at < cells.length; at++) {
        if (at % 2) {
          expect(cells[at].y).toBe(cells[at - 1].y);
          expect(cells[at].x).toBeGreaterThan(cells[at - 1].x);
        } else {
          expect(cells[at].x).toBe(cells[0].x);
          expect(cells[at].y).toBeGreaterThan(cells[at - 1].y);
        }
      }
    }
    await expect(
      menu.getByText("Relay endpoints", { exact: true }),
    ).toBeVisible();
    await menu.getByRole("button", { name: "Relayers" }).click();
    const table = page.getByRole("table", { name: "Public zkIntent relayers" });
    await expect(table.getByRole("row")).toHaveCount(3);
    await expect(
      page.getByRole("link", { name: "Relayer dashboard" }),
    ).toHaveAttribute("href", "/relayer");
    await expect(
      page.getByRole("link", { name: "Run your own relayer" }),
    ).toHaveAttribute(
      "href",
      "https://docs.sealpool.app/protocol/relayer-operations/",
    );
    const primary = table.getByRole("row", { name: /Primary hub/ });
    if (width === 390) {
      const url = primary.getByText(DEFAULT, { exact: true });
      const status = primary.getByText("Reachable", { exact: true });
      await expect(status).toBeVisible();
      const statusBounds = await status.boundingBox();
      const rowBounds = await primary.boundingBox();
      expect(statusBounds!.x + statusBounds!.width).toBeLessThanOrEqual(
        rowBounds!.x + rowBounds!.width,
      );
      expect(await url.evaluate((el) => el.getClientRects().length)).toBe(1);
    }
    await expect(
      primary.getByRole("cell", { name: "10.5%", exact: true }),
    ).toBeVisible();
    await expect(
      primary.getByRole("cell", { name: "7", exact: true }),
    ).toBeVisible();
    await expect(
      table
        .getByRole("row", { name: /peer\.example/ })
        .getByRole("cell", { name: "0%", exact: true }),
    ).toBeVisible();
    const fills = primary.getByRole("button", {
      name: /0 fills in the latest 1,000 finalized blocks, view onchain evidence/,
    });
    const fillWindow = width === 390 ? primary : table.locator("thead");
    await expect(
      fillWindow.getByText("Latest 1,000 finalized blocks", { exact: true }),
    ).toBeVisible();
    await expect(fills).toBeVisible();
    const rowBefore = await primary.boundingBox();
    await fills.click();
    const evidence = page.getByRole("dialog", { name: "Fill evidence" });
    await expect(evidence).toContainText("Finalized blocks");
    await expect(
      evidence.getByRole("link", { name: /Solver contract/ }),
    ).toBeVisible();
    expect(await primary.boundingBox()).toEqual(rowBefore);
    await evidence.getByRole("button", { name: "Close evidence" }).click();
    await expect(fills).toBeFocused();
    await fills.press("Enter");
    await expect(evidence).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(evidence).toBeHidden();
    await expect(fills).toBeFocused();
    await expect(
      table.getByRole("row", { name: /peer\.example/ }),
    ).toContainText("Connected to hub");
    offline = true;
    await page.goto("/?page=relayers");
    await expect(
      table.getByRole("row", { name: /peer\.example/ }),
    ).toContainText("Previously connected");
    await expect(table.getByRole("row", { name: /Primary hub/ })).toContainText(
      "Unavailable",
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });
}
