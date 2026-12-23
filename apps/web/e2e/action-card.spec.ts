import { expect, test, type Locator, type Page } from "./fixtures/test";
import { servePublicGas } from "./public-gas-fixture";

for (const width of [390, 1440]) {
  test(`action drafts, search and keyboard controls work at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/market?kind=rates*", (route) =>
      route.fulfill({ json: { rates: [] } }),
    );
    await page.goto(
      "/sandbox?network=ethereum#action=action=deposit&asset=USDC&amount=12.34",
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // The funds panel switches between Shield and Unshield only.
    await expect(
      dialog.getByRole("tablist", { name: "Account actions" }).getByRole("tab"),
    ).toHaveText(["Shield", "Unshield"]);
    await expect(
      dialog.getByRole("tab", { name: "Shield", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(dialog.locator("#demo-amount")).toHaveValue("12.34");
    await dialog
      .getByRole("button", { name: "Choose asset", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "Search assets" })
      .fill("wrapped ether");
    await expect(page.getByRole("option")).toHaveCount(1);
    await page
      .getByRole("textbox", { name: "Search assets" })
      .press("ArrowDown");
    await page.getByRole("option").press("Enter");
    await expect(
      dialog.getByRole("button", { name: "Choose asset", exact: true }),
    ).toContainText("WETH");
    await dialog.getByRole("tab", { name: "Unshield", exact: true }).click();
    await expect(
      dialog.getByRole("tab", { name: "Unshield", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await dialog.locator("#demo-amount").fill("5");
    await dialog.getByRole("tab", { name: "Shield", exact: true }).click();
    await expect(dialog.locator("#demo-amount")).toHaveValue("12.34");
    await expect(
      dialog.getByRole("button", { name: "Choose asset", exact: true }),
    ).toContainText("WETH");
    // Arrow keys move between the tabs and keep each draft.
    const deposit = dialog.getByRole("tab", { name: "Shield", exact: true });
    await expect(deposit).toBeFocused();
    await deposit.press("ArrowRight");
    await expect(
      dialog.getByRole("tab", { name: "Unshield", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      dialog.getByRole("tab", { name: "Unshield", exact: true }),
    ).toBeFocused();
    await expect(dialog.locator("#demo-amount")).toHaveValue("5");
    const box = await dialog.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
    await dialog
      .getByRole("button", {
        name: width <= 760 ? "Back" : "Close dialog",
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}

/** Samples the open panel on every frame while `trigger` runs. */
async function framesDuring(page: Page, trigger: () => Promise<void>) {
  await page.evaluate(() => {
    const state = { frames: [] as object[], running: true };
    (window as any).panelFrames = state;
    const sample = () => {
      const panel = document.querySelector<HTMLElement>(
        '.dock-panel:not([hidden]) > [role="dialog"]',
      );
      if (panel) {
        const { y, width, height } = panel.getBoundingClientRect();
        const content = panel.querySelector<HTMLElement>(".modal-content");
        state.frames.push({
          y: y + scrollY,
          width,
          height,
          // A panel never scrolls on its own: its content is never clipped.
          overflow: getComputedStyle(panel).overflowY,
          clipped:
            panel.scrollHeight > panel.clientHeight + 1 ||
            (content ? content.scrollHeight > content.clientHeight + 1 : false),
        });
      }
      if (state.running) requestAnimationFrame(sample);
    };
    sample();
  });
  await trigger();
  // Let layout settle after the last step.
  await page.waitForTimeout(400);
  return page.evaluate(() => {
    const state = (window as any).panelFrames;
    state.running = false;
    return state.frames as {
      y: number;
      width: number;
      height: number;
      overflow: string;
      clipped: boolean;
    }[];
  });
}

function expectInPlace(frames: Awaited<ReturnType<typeof framesDuring>>) {
  expect(frames.length).toBeGreaterThan(2);
  const [first] = frames;
  for (const frame of frames) {
    expect(Math.abs(frame.y - first.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(frame.width - first.width)).toBeLessThanOrEqual(1);
    expect(frame.overflow).toBe("visible");
    expect(frame.clipped).toBe(false);
  }
}

function expectNeverShrinks(frames: Awaited<ReturnType<typeof framesDuring>>) {
  for (let index = 1; index < frames.length; index++)
    expect(frames[index].height).toBeGreaterThanOrEqual(
      frames[index - 1].height - 1,
    );
}

test("the sandbox deposit panel docks in place and never scrolls on its own", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await servePublicGas(page);
  await page.goto(
    "/sandbox?network=ethereum#action=action=deposit&asset=USDC&amount=100",
  );
  const dialog = page.getByRole("dialog");
  // A docked, non-blocking panel beside the page, which stays usable.
  await expect(
    page
      .getByRole("complementary", { name: "Details", exact: true })
      .getByRole("dialog", { name: "Shield", exact: true }),
  ).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "false");
  await expect(page.getByRole("main")).toBeVisible();
  const label = dialog.locator('label[for="demo-amount"]');
  const input = dialog.locator(".amount-input");
  await expect(label).toHaveText("You shield");
  const labelBox = (await label.boundingBox())!;
  expect(
    (await input.boundingBox())!.y - labelBox.y - labelBox.height,
  ).toBeGreaterThanOrEqual(6);

  const click = (target: Locator) => () => target.click();
  // Switching tabs keeps the panel where it is.
  expectInPlace(
    await framesDuring(
      page,
      click(dialog.getByRole("tab", { name: "Unshield", exact: true })),
    ),
  );
  const deposit = dialog.getByRole("tab", { name: "Shield", exact: true });
  await deposit.click();
  await expect(deposit).toBeFocused();
  await expect(dialog.getByLabel("You shield", { exact: true })).toHaveValue(
    "100",
  );
  // The review replaces the form in the same panel, which does not shrink.
  const review = await framesDuring(
    page,
    click(
      dialog.getByRole("button", { name: "Review shielding", exact: true }),
    ),
  );
  expectInPlace(review);
  expectNeverShrinks(review);
  await expect(
    dialog.getByRole("button", { name: "Confirm demo shielding", exact: true }),
  ).toBeVisible();
});

test("the sandbox top-bar Shield funds opens Shield and pulses its form", async ({
  page,
}) => {
  await servePublicGas(page);
  await page.goto("/sandbox?network=ethereum#swap");
  const ticket = page.getByRole("region", { name: "Swap assets" });
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  const sell = ticket.getByLabel("Swap amount", { exact: true });
  const buy = ticket.getByLabel("Buy amount (minimum receive)");
  await sell.fill("12");
  await buy.fill("11.9");
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Shield funds", exact: true })
    .click();
  await expect(
    page.getByRole("tab", { name: "Shield", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() =>
      page
        .locator(".shield-account")
        .evaluate((card) =>
          card
            .getAnimations()
            .some((animation) => animation.playState === "running"),
        ),
    )
    .toBe(true);
  await expect(
    page.getByRole("dialog", { name: "Shield", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Swap", exact: true })
    .click();
  await expect(sell).toHaveValue("12");
  await expect(buy).toHaveValue("11.9");
});

test("the Shield review replaces the form and keeps the draft when the wallet sidebar opens", async ({
  page,
}) => {
  await servePublicGas(page);
  await page.goto("/sandbox?network=ethereum#shield");
  const card = page.getByRole("region", { name: "Private account actions" });
  await card.getByLabel("Amount", { exact: true }).fill("100");
  await card.getByRole("button", { name: "Shield", exact: true }).click();
  const panel = page.locator(".shield-page aside .modal");
  await expect(panel).toBeVisible();
  for (const width of [1440, 1071, 1021, 1440]) {
    await page.setViewportSize({ width, height: 990 });
    await expect(card).toBeHidden();
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
      0,
    );
  }
  await panel.getByRole("button", { name: "Close dialog" }).click();
  await expect(card.getByLabel("Amount", { exact: true })).toHaveValue("100");
});

test("a Shield deposit panel never shrinks from review through the proof to success", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await servePublicGas(page);
  // Let the browser fetch and decode the actual recording, without emitting sound in CI.
  await page.addInitScript(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      this.disconnect();
      document.documentElement.dataset.chimes =
        (document.documentElement.dataset.chimes ?? "") +
        this.buffer?.duration +
        ",";
      start.apply(this, args);
    };
  });
  const chimes = () =>
    page.evaluate(
      () =>
        document.documentElement.dataset.chimes
          ?.split(",")
          .filter(Boolean)
          .map(Number) ?? [],
    );
  await page.goto("/sandbox?network=ethereum#shield");
  const card = page.getByRole("region", {
    name: "Private account actions",
  });
  await card.getByLabel("Amount", { exact: true }).fill("100");
  const frames = await framesDuring(page, async () => {
    await card.getByRole("button", { name: "Shield", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Shield", exact: true });
    await expect(card).toBeHidden();
    await expect(
      page
        .locator(".shield-page")
        .getByRole("complementary")
        .getByRole("dialog"),
    ).toBeVisible();
    await expect(dialog).toContainText("$100.00 USDC");
    await dialog
      .getByRole("button", { name: "Confirm demo shielding", exact: true })
      .click();
    await expect(dialog).toHaveCSS("box-shadow", "none");
    await expect(dialog).toHaveCSS("background-image", "none");
    expect(await chimes()).toEqual([]);
    await dialog
      .getByRole("button", { name: "Simulate submission", exact: true })
      .click({ timeout: 90000 });
    await expect(
      dialog.getByRole("heading", { name: "Demo deposit complete" }),
    ).toBeVisible();
    await expect(dialog).toHaveCSS("box-shadow", "none");
    await expect(dialog).toHaveCSS("background-image", "none");
  });
  await expect.poll(chimes).toHaveLength(1);
  expect((await chimes())[0]).toBeCloseTo(2, 0);
  expectInPlace(frames);
  expectNeverShrinks(frames);
});
