import { expect, test, type Page } from "./fixtures/test";
import { saveLockedAccount } from "./fixtures/account-setup";
import { accountCatalog } from "./fixtures/seal-pool";
import config from "../test-support/fork-deployment.ts";

test.beforeEach(async ({ page }) => {
  // Exercise the real account app even when the local server has no deployment.
  await page.route(accountCatalog, (route) => route.fulfill({ json: config }));
});

async function nextFrameNavigation(page: Page, label: string) {
  return page.evaluate(async (label) => {
    // Select the visible navigation directly without warming a route on hover.
    const button = document.querySelector<HTMLButtonElement>(
      `.mac-sidebar button[aria-label="${label}"], header .topnav-tabs .nav-item[aria-label="${label}"], header .topnav-icon[aria-label="${label}"]`,
    )!;
    button.click();
    await new Promise(requestAnimationFrame);
    return {
      title: document.querySelector(".topbar h1")?.textContent,
      selected: button.getAttribute("aria-current"),
    };
  }, label);
}

for (const path of ["/", "/sandbox"]) {
  test(`${path} navigation responds on the next frame while data is pending`, async ({
    page,
  }) => {
    // A first visit opens signup, which has no main navigation.
    if (path === "/") await saveLockedAccount(page, config);
    // Deliberately leave reads pending. Navigating must never wait for them.
    await page.route("**/api/market?*", () => {});
    await page.route("**/api/*rpc*", () => {});
    for (const rpc of [config.rpcUrl, ...config.rpcFallbacks])
      await page.route(rpc, () => {});
    await page.route(`${config.relayerUrl}/**`, () => {});
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(path);
    await expect(page.locator(".app-shell")).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    // Consecutive frames, with no wait for page content or network responses.
    for (let round = 0; round < 2; round++) {
      for (const label of [
        "Settings",
        "Swap",
        "Shielded transfers",
        "Activity",
        "Pool",
        "Overview",
      ]) {
        expect(await nextFrameNavigation(page, label), label).toEqual({
          title: label,
          selected: "page",
        });
      }
    }
    await expect(
      page.locator(".overview-top, .locked-account-card"),
    ).toBeVisible();
    await expect(page.locator("#main-content")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    expect(errors).toEqual([]);
  });

  test(`${path} a slow page module never holds navigation or replaces a newer destination`, async ({
    page,
  }) => {
    // The account app bundles its pages; only the sandbox loads page modules
    // on demand (Swap, Settings).
    test.skip(
      path === "/",
      "No page module loads on demand in the account app",
    );
    const name = "Swap";
    const module = "SwapPage";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = false;
    await page.route(`**/${module}.tsx*`, async (route) => {
      requested = true;
      await gate;
      await route.continue();
    });
    await page.route("**/api/market?*", (route) =>
      route.fulfill({ json: { rates: [], prices: {} } }),
    );
    await page.goto(path);
    await expect(page.locator(".overview-top")).toBeVisible();
    try {
      expect(await nextFrameNavigation(page, name)).toEqual({
        title: name,
        selected: "page",
      });
      await expect.poll(() => requested).toBe(true);
      await expect(page.locator(".overview-top")).toHaveCount(0);
      expect(await nextFrameNavigation(page, "Overview")).toEqual({
        title: "Overview",
        selected: "page",
      });
      release();
      await expect(page.locator(".overview-top")).toBeVisible();
      await expect(page.locator(".topbar h1")).toHaveText("Overview");
      await page
        .getByRole("navigation", { name: "Main navigation", exact: true })
        .getByRole("button", { name, exact: true })
        .hover();
      expect(await nextFrameNavigation(page, name)).toEqual({
        title: name,
        selected: "page",
      });
      await expect(page.locator("#main-content")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(
        page.getByRole("region", { name: "Swap assets" }),
      ).toBeVisible();
    } finally {
      release();
    }
  });
}
