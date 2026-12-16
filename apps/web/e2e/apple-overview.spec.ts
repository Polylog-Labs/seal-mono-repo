import { expect, test, type Page } from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { installPool } from "./fixtures/seal-pool";
import { shot } from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";
import mock from "../test-support/fork-deployment.ts";

test.beforeEach(async ({ page }, info) => {
  if (info.project.name !== "Safari") await mockAppleBridge(page);
});

async function sandbox(page: Page) {
  await installPool(page, mock);
  await page.getByRole("button", { name: "Try sandbox", exact: true }).click();
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
}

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

test(
  "asset actions keep the selected sandbox token",
  { tag: "@phone" },
  async ({ page }, info) => {
    await sandbox(page);
    const row = page.getByTestId("asset-USDT");
    await row.getByRole("button", { name: /^USDT/ }).tap();
    const asset = page.locator(".asset-page");
    await expect(asset).toContainText("2,500");
    await shot(page, info.project.name + "-Tether");
    for (const label of ["Deposit", "Withdraw", "Send"]) {
      await asset.getByRole("button", { name: label, exact: true }).tap();
      const panel = page.getByRole("dialog");
      await expect(panel).toBeVisible();
      await expect(panel).toContainText("USDT");
      await shot(page, info.project.name + "-Tether" + label);
      if (label === "Deposit")
        await page.getByRole("button", { name: "Back", exact: true }).tap();
      else await panel.getByRole("button", { name: "Close dialog" }).tap();
      await expect(asset).toBeVisible();
    }
    await asset.getByRole("button", { name: "Swap", exact: true }).tap();
    await expect(
      page.getByRole("button", { name: "Swap from", exact: true }),
    ).toContainText("USDT");
    await expect(
      page.getByRole("button", { name: "Swap to", exact: true }),
    ).not.toContainText("USDT");
  },
);

test(
  "private address fits the Receive column and only the user collapses the sidebar",
  { tag: "@mac" },
  async ({ page }) => {
    await page.setViewportSize({ width: 1271, height: 825 });
    await fundedAccount(page);
    const sidebar = page.locator(".mac-sidebar");
    const collapse = sidebar.getByRole("button", { name: "Collapse sidebar" });
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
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
    await expect
      .poll(async () =>
        Promise.all([
          sidebar.boundingBox(),
          ticket.boundingBox(),
          share.boundingBox(),
        ]),
      )
      .toEqual(before);
    await shot(page, "macOS-ReceiveAddress");
    await panel.getByRole("button", { name: "Close dialog" }).click();
    await collapse.click();
    const expand = sidebar.getByRole("button", { name: "Expand sidebar" });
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

test("the balance outline follows input and respects Reduce Motion", async ({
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
