import { expect, test, type Page } from "./fixtures/test";
import config from "../test-support/sepolia-config.json" with { type: "json" };
import { accountSignup } from "./fixtures/account-setup";
import { serveAaveRates } from "./public-rates-fixture";
import { serveSwapQuotes } from "./swap-quote-fixture";

const pages = [
  ["overview", "Overview", ".overview-top"],
  ["swap", "Swap", '[aria-label="Swap assets"]'],
  ["notes", "Shielded transfers", ".transfers-page"],
  ["activity", "Activity", ".activity-panel"],
  ["pool", "Pool", ".pool-overview"],
  ["settings", "Settings", ".protocol-fees"],
] as const;

async function prepare(page: Page) {
  await page.route(/\/(?:local|testnet)-config\.json(?:\?|$)/, (route) =>
    route.fulfill({ json: config }),
  );
  await page.addInitScript(() =>
    localStorage.setItem("seal:appearance", "blue"),
  );
  await page.route("**/api/market?*", (route) =>
    route.fulfill({ json: { rates: [], prices: {} } }),
  );
  await serveAaveRates(page);
  await serveSwapQuotes(page);
  // No wallet connection or real chain/service traffic is needed for page layout.
  for (const rpc of [config.rpcUrl, ...config.rpcFallbacks])
    await page.route(rpc, () => {});
  await page.route("**/api/*rpc*", () => {});
  await page.route(`${config.relayerUrl}/**`, (route) =>
    route.fulfill({ status: 503, json: { error: "Offline fixture" } }),
  );
}

const mobileLabels: Record<string, string> = {
  "Shielded transfers": "Transfers",
};
async function firstFrames(page: Page, label: string) {
  // Phones: pages outside the bottom bar are under its "More".
  const mobile = page.getByRole("navigation", { name: "Mobile navigation" });
  if (
    (await mobile.isVisible()) &&
    !(await mobile
      .getByRole("button", { name: mobileLabels[label] ?? label, exact: true })
      .count())
  ) {
    await mobile.getByRole("button", { name: "More", exact: true }).click();
    await expect(page.locator(".mobile-more-pages")).toBeVisible();
  }
  return page.evaluate(
    async ({ label, mobileLabel }) => {
      const started = performance.now();
      const frames: {
        elapsed: number;
        loading: string[];
        title?: string | null;
      }[] = [];
      // The sidebar, top bar links and settings icon, pages and tools folded into
      // its "More" menu, and the phone's bottom bar and its "More" list.
      const named = [
        ...document.querySelectorAll<HTMLButtonElement>(
          ".mac-sidebar button.nav-item, header .topnav-tabs .nav-item, header .topnav-icon, .nav-menu-page, .nav-menu-row, .mobile-nav button, .mobile-more-pages button",
        ),
      ].filter((button) =>
        [label, mobileLabel].some(
          (name) =>
            button.getAttribute("aria-label") === name ||
            button.textContent?.trim() === name,
        ),
      );
      // More covers the Settings gear while preserving the toolbar's space.
      // Click the visible row without preloading its module on hover.
      const button = named.find((candidate) =>
        candidate.checkVisibility({ checkVisibilityCSS: true }),
      );
      if (!button) throw new Error(`No visible navigation for ${label}`);
      button.click();
      await new Promise<void>((resolve) => {
        const sample = () => {
          const elapsed = performance.now() - started;
          frames.push({
            elapsed,
            title: document.querySelector(".topbar h1")?.textContent,
            loading: [
              ...document.querySelectorAll<HTMLElement>(
                "[data-loading-fallback], .deferred-panel, .wallet-dialog-loading",
              ),
            ]
              .filter(
                (node) =>
                  node.checkVisibility({
                    checkVisibilityCSS: true,
                    checkOpacity: true,
                  }) ||
                  [...node.children].some((child) =>
                    child.checkVisibility({
                      checkVisibilityCSS: true,
                      checkOpacity: true,
                    }),
                  ),
              )
              .map((node) => node.textContent?.trim() || "loading"),
          });
          if (elapsed < 220) requestAnimationFrame(sample);
          else resolve();
        };
        requestAnimationFrame(sample);
      });
      return frames;
    },
    { label, mobileLabel: mobileLabels[label] ?? label },
  );
}

for (const path of ["/", "/sandbox"]) {
  for (const width of [1440, 390]) {
    test(`${path}: all pages avoid transient loading cards at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await prepare(page);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // Signed-out Overview ends at full-screen signup, so visit it last.
      await page.goto(path === "/" ? "/?page=status" : path);
      await expect(page.locator(".topbar h1")).toHaveText(
        path === "/" ? "Status" : "Overview",
      );
      for (const [route, label, selector] of [...pages.slice(1), pages[0]]) {
        const frames = await firstFrames(page, label);
        expect(
          frames
            .filter((frame) => frame.elapsed < 250)
            .flatMap((frame) => frame.loading),
          label,
        ).toEqual([]);
        if (path === "/" && route === "overview") {
          await expect(accountSignup(page)).toBeVisible();
          await expect(
            page.locator(".overview-top, .overview-assets, .activity-panel"),
          ).toHaveCount(0);
        } else {
          await expect(page.locator(".topbar h1")).toHaveText(label);
          await expect(page.locator(selector).first()).toBeVisible();
        }
        await expect(page.locator("[data-loading-fallback]")).toHaveCount(0);
        await page.screenshot({
          path: info.outputPath(`${route}-${width}.png`),
        });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
          label,
        ).toBe(true);
      }
      if (path === "/sandbox") {
        // Check the projection in a populated sandbox too, on both layouts.
        await expect(
          page.getByRole("region", { name: "Asset balances" }),
        ).toBeVisible();
        await page
          .getByRole("button", { name: "Projected balance", exact: true })
          .click();
        const growth = page.getByRole("dialog", { name: "Projected balance" });
        await expect(growth.locator(".growth-panel")).toBeVisible();
        await growth
          .getByRole("button", {
            name: width <= 760 ? "Back" : "Close dialog",
            exact: true,
          })
          .click();
        await expect(growth).toHaveCount(0);
      }
      expect(errors).toEqual([]);
    });
  }
}

for (const [route, label, selector] of pages) {
  test(`sandbox cold reload opens ${label} directly without an interim card`, async ({
    page,
  }) => {
    await prepare(page);
    await page.goto(`/sandbox?network=ethereum#${route}`);
    await expect(page.locator(".topbar h1")).toHaveText(label);
    await expect(page.locator(selector).first()).toBeVisible();
    await expect(page.locator(".deferred-panel")).toHaveCount(0);
    await expect(page.locator("[data-loading-fallback]")).toHaveCount(0);
    await page.reload();
    await expect(page.locator(".topbar h1")).toHaveText(label);
    await expect(page.locator(selector).first()).toBeVisible();
  });
}

test("slow settings load as one view; quick cancellation never paints stale feedback", async ({
  page,
}) => {
  await prepare(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/PreviewSettingsPage.tsx*", async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto("/sandbox");
  await expect(page.locator(".overview-top")).toBeVisible();
  try {
    const frames = await firstFrames(page, "Settings");
    expect(
      frames
        .filter((frame) => frame.elapsed < 250)
        .flatMap((frame) => frame.loading),
    ).toEqual([]);
    await expect(
      page.locator(
        '[data-loading-fallback="Loading settings…"] .loading-status',
      ),
    ).toBeVisible();
    // No lower settings cards may arrive above a still-loading first section.
    await expect(
      page.locator(".protocol-fees, [aria-label='About the sandbox']"),
    ).toHaveCount(0);
    await firstFrames(page, "Overview");
    release();
    await expect(page.locator(".overview-top")).toBeVisible();
    await expect(page.locator("[data-loading-fallback]")).toHaveCount(0);
    await expect(
      page.locator(".protocol-fees, [aria-label='About the sandbox']"),
    ).toHaveCount(0);
    await firstFrames(page, "Settings");
    await expect(page.locator(".protocol-fees")).toBeVisible();
    await expect(
      page.getByRole("region", { name: "About the sandbox" }),
    ).toBeVisible();
  } finally {
    release();
  }
});
