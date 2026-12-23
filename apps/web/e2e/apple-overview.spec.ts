import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../src/files";
import { expect, test, type Page } from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { checkDesktopOverview } from "./fixtures/overview-layout";
import { checkOrderTabs } from "./fixtures/orders-layout";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { installPool } from "./fixtures/seal-pool";
import { shot } from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";
import mock from "../test-support/fork-deployment.ts";

test.beforeEach(async ({ page }, info) => {
  if (info.project.name !== "Safari") await mockAppleBridge(page);
});

test("five orders are visible before scrolling and switching tabs preserves the height @mac", async ({
  page,
}) => {
  const orders = await checkOrderTabs(page);
  await orders.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "Mac-Orders");
});

async function sandbox(page: Page) {
  await installPool(page, mock);
  await page
    .getByRole("button", { name: "Try sandbox mode", exact: true })
    .click();
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
}

test("only the iPhone app hides scroll indicators and the page still scrolls", async ({
  page,
}, info) => {
  await sandbox(page);
  const phoneApp = info.project.name === "iPhone";
  const indicators = await page.evaluate(() =>
    [document.documentElement, document.querySelector(".app-body")!].map(
      (el) => getComputedStyle(el).scrollbarWidth,
    ),
  );
  for (const value of indicators) expect(value === "none").toBe(phoneApp);
  if (!phoneApp) return;
  await page.evaluate(() => window.scrollBy(0, 160));
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  await page
    .getByTestId("asset-USDT")
    .getByRole("button", { name: /^USDT/ })
    .click();
  await expect(page.locator(".asset-page")).toBeVisible();
});

test("the Mac toolbar groups language and notifications and keeps yield at the bottom @mac", async ({
  page,
}) => {
  await sandbox(page);
  await checkDesktopOverview(page);
});

for (const mode of ["wallet", "sandbox"])
  test(
    `choosing a page from More never exposes the previous page in the ${mode}`,
    { tag: "@ios" },
    async ({ page }) => {
      if (mode === "wallet") await fundedAccount(page);
      else await sandbox(page);
      const tabs = page.locator(".mobile-tabs");
      const more = tabs.getByRole("button", { name: "More", exact: true });
      const menu = page.getByRole("navigation", { name: "More pages" });
      const overview = page.locator(".overview-top");
      await more.click();
      await expect(menu).toBeVisible();
      const sections = await menu
        .getByRole("group")
        .evaluateAll((groups) =>
          groups.map((group) =>
            Array.from(
              group.querySelectorAll("button"),
              (button) => button.getAttribute("aria-label")!,
            ),
          ),
        );
      expect(sections).toEqual([
        ["Swap", "Shield", "Pool", "Proof of funds"],
        ["Relayers", "Gas", "Status", "Settings"],
      ]);
      const labels = sections.flat();
      for (const name of labels) {
        await expect(menu).toBeVisible();
        const row = menu.getByRole("button", { name, exact: true });
        const colors = () =>
          row.evaluate((button) => {
            const { backgroundColor, color } = getComputedStyle(button);
            return { backgroundColor, color };
          });
        const idle = await colors();
        // Inspect each DOM commit. A screenshot after navigation misses a
        // single frame of the balance between the list and the destination.
        await overview.evaluate((old) => {
          const observer = new MutationObserver(() => {
            if (!old.isConnected) return observer.disconnect();
            if (old.checkVisibility({ checkVisibilityCSS: true }))
              document.documentElement.dataset.exposedOverview = "1";
          });
          observer.observe(document.querySelector(".app-body")!, {
            childList: true,
            subtree: true,
          });
        });
        await row.tap();
        await expect(menu).toHaveCount(0);
        await expect(overview).toHaveCount(0);
        await expect(page.locator("html"), name).not.toHaveAttribute(
          "data-exposed-overview",
        );
        await more.tap();
        await expect(row).toBeVisible();
        expect(await colors(), name).toEqual(idle);
        await page
          .getByRole("dialog", { name: "More" })
          .getByRole("button", { name: "Back" })
          .tap();
        await expect(menu).toHaveCount(0);
        await tabs
          .getByRole("button", { name: "Overview", exact: true })
          .click();
        await expect(overview).toBeVisible();
        await more.click();
      }
    },
  );

test(
  "More stays visible until a slow sandbox page is ready",
  { tag: "@ios" },
  async ({ page }) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const settings = /\/PreviewSettingsPage\.tsx(?:\?.*)?$/;
    await page.route(settings, async (route) => {
      await hold;
      await route.continue();
    });
    await sandbox(page);
    const menu = page.getByRole("navigation", { name: "More pages" });
    try {
      await Promise.all([
        page.waitForRequest(settings),
        navigateMobile(page, "Settings"),
      ]);
      await page.waitForURL(/#settings$/);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expect(await menu.isVisible()).toBe(true);
    } finally {
      release();
    }
    await expect(menu).toHaveCount(0);
    await expect(page.locator(".settings-page")).toBeVisible();
  },
);

test("all secondary pages stay in sandbox and work offline", async ({
  page,
}, info) => {
  await sandbox(page);
  const mac = info.project.name === "macOS";
  const serviceReads: string[] = [];
  await page.route(/^https?:\/\//, (route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(page.url()).origin) return route.fallback();
    if (
      /\.example$/.test(url.host) ||
      /\/(relay|health|intents)\b/.test(url.pathname)
    )
      serviceReads.push(url.host);
    return route.abort();
  });
  const go = async (name: string) => {
    if (mac)
      await page
        .locator(".mac-sidebar")
        .getByRole("button", { name, exact: true })
        .click();
    else await navigateMobile(page, name);
    await expect(page.locator(".sandbox-shell")).toBeVisible();
  };
  const layout = async (name: string) => {
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      )
      .toBeLessThanOrEqual(1);
    await shot(page, info.project.name + "-Example" + name);
  };
  await go("Gas");
  const fees = page.locator(".gas-table");
  await expect(fees).toContainText("Example relayer fee in USDC.");
  await expect(page.locator(".gas-station")).toContainText("0.14 gwei");
  await expect(fees).not.toContainText("Relayed: signed with a permit");
  await page.getByRole("radio", { name: "USDT", exact: true }).click();
  await expect(fees).toContainText("Example relayer fee in USDT.");
  await layout("Gas");
  await go("Proof of funds");
  const report = page.locator(".aml-page");
  await expect(report).toContainText("This preview uses demo activity");
  await report.getByRole("radio", { name: "Deposits" }).check();
  await expect(
    report.getByRole("button", { name: /Generate report|Save PDF/ }),
  ).toHaveCount(0);
  await layout("Report");
  await go("Status");
  await expect(page.locator(".status-page")).toContainText("Sandbox data only");
  await layout("Status");
  await go("Relayers");
  const relayers = page.getByRole("table", {
    name: "Public zkIntent relayers",
  });
  await expect(relayers).toContainText("relay.example");
  await expect(relayers).toContainText("fallback.example");
  await expect(page.locator(".intent-directory")).not.toContainText(
    "Fills verified onchain.",
  );
  await layout("Relayers");
  await go("Overview");
  await expect(page.getByTestId("asset-USDT")).toBeVisible();
  expect(serviceReads).toEqual([]);
});

test("asset actions keep the selected sandbox token", async ({
  page,
}, info) => {
  await sandbox(page);
  const row = page.getByTestId("asset-USDT");
  await row.getByRole("button", { name: /^USDT/ }).click();
  const asset = page.locator(".asset-page");
  await expect(asset).toContainText("2,500");
  const daily = asset.locator(".asset-page-daily");
  await expect(daily).toContainText("Estimated per day");
  await expect(daily.locator("strong")).toHaveText(/^0\.\d+ USDT$/);
  await shot(page, info.project.name + "-Tether");
  for (const label of ["Shield", "Unshield"]) {
    await asset.getByRole("button", { name: label, exact: true }).click();
    const panel = page.getByRole("dialog");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("USDT");
    await shot(page, info.project.name + "-Tether" + label);
    if (info.project.name === "macOS") {
      await expect(page.locator(".mac-sidebar")).toBeVisible();
      await panel.getByRole("button", { name: "Close dialog" }).click();
    } else {
      await expect(panel.locator(".close-modal")).toHaveCount(0);
      await panel.getByRole("button", { name: "Back", exact: true }).tap();
    }
    await expect(asset).toBeVisible();
  }
  await asset.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("tabpanel", { name: "Send" });
  const picker = send.getByRole("button", { name: "Transfer asset" });
  await expect(picker).toContainText("USDT");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(send.getByLabel("Amount", { exact: true })).toHaveValue("");
  await shot(page, info.project.name + "-TetherSend");
  await picker.click();
  await page.getByRole("option", { name: /USDC/ }).click();
  await expect(picker).toContainText("USDC");
  if (info.project.name === "macOS")
    await page
      .locator(".mac-sidebar")
      .getByRole("button", { name: "Overview" })
      .click();
  else await navigateMobile(page, "Overview");
  await row.getByRole("button", { name: /^USDT/ }).click();
  await asset.getByRole("button", { name: "Swap", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Swap from", exact: true }),
  ).toContainText("USDT");
  await expect(
    page.getByRole("button", { name: "Swap to", exact: true }),
  ).toHaveText("USDC");
});

test(
  "private address replaces Receive and keeps the sidebar preference",
  { tag: "@mac" },
  async ({ page }) => {
    await page.setViewportSize({ width: 1271, height: 825 });
    await fundedAccount(page);
    const sidebar = page.locator(".mac-sidebar");
    const collapse = sidebar.getByRole("button", { name: "Collapse sidebar" });
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    const settings = sidebar.getByRole("button", { name: "Settings" });
    const row = (await settings.boundingBox())!;
    const button = (await collapse.boundingBox())!;
    expect(button.x).toBeGreaterThanOrEqual(row.x + row.width);
    expect(button.y).toBeGreaterThan(740);
    expect(button.y + button.height / 2).toBeCloseTo(row.y + row.height / 2, 0);
    await sidebar.getByRole("button", { name: "Shielded transfers" }).click();
    await page.getByRole("tab", { name: "Receive", exact: true }).click();
    const share = page.getByRole("button", {
      name: "My private address",
      exact: true,
    });
    await expect(share).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    const ticket = page.locator(".transfers-page .shield-account");
    // Send is taller. Finish its tab transition before measuring Receive.
    await expect
      .poll(() =>
        ticket.evaluate((element) => {
          const height = (selector: string) =>
            element.querySelector(selector)!.getBoundingClientRect().height;
          return Math.abs(
            height(".action-card-height") - height(".action-card-content"),
          );
        }),
      )
      .toBeLessThan(1);
    const before = await Promise.all([
      sidebar.boundingBox(),
      ticket.boundingBox(),
      share.boundingBox(),
    ]);
    await share.click();
    const panel = page.getByRole("dialog", { name: "Your private address" });
    const codes = panel.getByRole("button", { name: "Pause the codes" });
    await expect(codes).toBeInViewport({ ratio: 1 });
    await codes.click();
    await expect(panel.locator(".receive-owners")).toHaveCount(0);
    await expect(collapse).toBeVisible();
    await expect(ticket).toBeHidden();
    await expect(share).toBeHidden();
    await expect.poll(() => sidebar.boundingBox()).toEqual(before[0]);
    await shot(page, "macOS-ReceiveAddress");
    await panel.getByRole("button", { name: "Close dialog" }).click();
    await expect
      .poll(async () =>
        Promise.all([
          sidebar.boundingBox(),
          ticket.boundingBox(),
          share.boundingBox(),
        ]),
      )
      .toEqual(before);
    await collapse.click();
    const expand = sidebar.getByRole("button", { name: "Expand sidebar" });
    await expect(
      sidebar.getByRole("link", { name: "SEAL home" }),
    ).toBeVisible();
    await expect(expand).toBeInViewport();
    expect((await expand.boundingBox())!.y).toBeGreaterThan(
      (await settings.boundingBox())!.y,
    );
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(async () => (await sidebar.boundingBox())!.width)
      .toBeLessThan(90);
    await page.reload();
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(collapse).toBeVisible();
    await expect
      .poll(async () => (await sidebar.boundingBox())!.width)
      .toEqual(before[0]!.width);
  },
);

test("only the desktop balance has a pointer outline and it respects Reduce Motion", async ({
  page,
}, info) => {
  await sandbox(page);
  const card = page.locator(".overview-top > .balance-card");
  const box = (await card.boundingBox())!;
  const angle = () =>
    card.evaluate((element: HTMLElement) =>
      element.style.getPropertyValue("--card-edge-angle"),
    );
  const point = async (fraction: number) => {
    const x = box.x + box.width * fraction;
    const y = box.y + box.height * 0.55;
    if (info.project.name === "macOS") await page.mouse.move(x, y);
    else await page.touchscreen.tap(x, y);
  };
  if (info.project.name !== "macOS") {
    // The blue fill can stay. The border uses a separate conic gradient.
    await expect(card).not.toHaveCSS("background-image", /conic-gradient/);
    await expect(card).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    await expect(card).toHaveCSS("box-shadow", "none");
    await point(0.2);
    await point(0.8);
    expect(await angle()).toBe("");
    return;
  }
  await expect(card).toHaveCSS("background-image", /gradient.*gradient/);
  await point(0.2);
  await expect.poll(angle).not.toBe("");
  const first = await angle();
  await point(0.8);
  await expect.poll(angle).not.toBe(first);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(angle).toBe("");
  await point(0.3);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  expect(await angle()).toBe("");
});

test(
  "direct payment is a full page with Back and retry when fees stall",
  { tag: "@phone" },
  async ({ page }, info) => {
    await page.setViewportSize({ width: 440, height: 956 });
    await page.emulateMedia({ colorScheme: "dark" });
    await fundedAccount(page, { aaveAprBps: 500 });
    await navigateMobile(page, "Shielded transfers");
    const card = page.getByRole("tabpanel", { name: "Send" });
    const to = paymentAddress({
      spendKeyHash: 123n,
      viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
    });
    await card.getByLabel("To", { exact: true }).fill(to);
    await card.getByLabel("Amount", { exact: true }).fill("5");
    await card.getByRole("radio", { name: /^Direct/ }).check();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let stalled = true;
    let reads = 0;
    await page.route("**/relay/quote", async (route) => {
      if (!stalled) return route.fallback();
      reads++;
      await held;
      await route.abort().catch(() => {});
    });
    const dialog = page.getByRole("dialog", { name: "Review direct payment" });
    const back = dialog.getByRole("button", { name: "Back", exact: true });
    const retry = dialog.getByRole("button", { name: "Try again" });
    try {
      await card.getByRole("button", { name: /^Review transfer/ }).tap();
      await expect(back).toBeInViewport();
      await expect(
        dialog.locator(".close-modal, .phone-close, .lucide-x"),
      ).toHaveCount(0);
      await expect(page.locator(".topbar")).toBeHidden();
      await expect.poll(() => reads).toBeGreaterThan(0);
      await expect(
        dialog.getByRole("button", { name: /Getting fee/ }),
      ).toBeDisabled();
      const content = dialog.locator(".modal-content");
      expect(
        await content.evaluate((el) => el.getBoundingClientRect().left),
      ).toBe(16);
      expect(
        await back.evaluate((el) => el.getBoundingClientRect().height),
      ).toBeGreaterThanOrEqual(44);
      // Back must release this review before its outstanding quote returns.
      await back.tap();
      const reopen = card.getByRole("button", { name: /^Review transfer/ });
      await expect(reopen).toBeEnabled({ timeout: 3000 });
      const count = reads;
      await reopen.tap();
      await expect.poll(() => reads, { timeout: 3000 }).toBeGreaterThan(count);
      await shot(page, info.project.name + "-DirectReview");
      await expect(retry).toBeVisible({ timeout: 15000 });
      await expect(
        dialog.getByRole("button", { name: "Confirm payment" }),
      ).toHaveCount(0);
      await shot(page, info.project.name + "-DirectRetry");
    } finally {
      stalled = false;
      release();
    }
    await retry.tap();
    await expect(
      dialog.getByRole("button", { name: "Confirm payment" }),
    ).toBeVisible();
    await shot(page, info.project.name + "-DirectReady");
    await back.tap();
    await expect(card.getByLabel("Amount", { exact: true })).toHaveValue("5");
    await expect(
      card.getByRole("button", { name: "Change recipient" }),
    ).toBeVisible();
    await expect(card.getByRole("radio", { name: /^Direct/ })).toBeChecked();
  },
);
