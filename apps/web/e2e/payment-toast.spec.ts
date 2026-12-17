import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures/test";

/** The notification of a payment that came in (fixtures/payment-toast.tsx). */
const fixture = (query = "") => `/e2e/fixtures/payment-toast.html?${query}`;

async function expectGreenRim(toast: Locator) {
  const green = await toast
    .locator(".payment-toast-title")
    .evaluate((el) => getComputedStyle(el).color);
  for (const side of ["top", "right", "bottom", "left"]) {
    await expect(toast).toHaveCSS("border-" + side + "-color", green);
    await expect(toast).toHaveCSS("border-" + side + "-style", "solid");
    await expect(toast).toHaveCSS("border-" + side + "-width", "1px");
  }
}

for (const [name, width] of [
  ["desktop", 1440],
  ["phone", 390],
  ["small phone", 320],
] as const)
  test(`a payment received is a card with its token and amount (${name})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(fixture("dark=1"));
    const toast = page.getByRole("status");
    await expect(toast).toContainText("Payment received");
    await expect(toast).toBeInViewport({ ratio: 1 });
    await expectGreenRim(toast);
    // A stablecoin to the cent.
    await expect(toast.locator(".payment-toast-amount")).toHaveText(
      "+1,000.00 USDC",
    );
    await expect(toast).toContainText("It’s final: nothing to claim.");
    await expect(toast.locator(".token-badge")).toHaveCount(1);
    await page.waitForTimeout(2_000);
    // Centred: as wide as a phone's screen, a card on a desktop.
    const box = (await toast.boundingBox())!;
    expect(Math.abs(box.x * 2 + box.width - width)).toBeLessThan(2);
    expect(box.width).toBeGreaterThan(Math.min(425, width - 40));
    expect(await toast.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath("payment-toast.png") });
  });

test("several payments share one card, each token shown once", async ({
  page,
}) => {
  await page.goto(fixture("many=1"));
  const toast = page.getByRole("status");
  await expect(toast).toContainText("2 payments received");
  await expectGreenRim(toast);
  await expect(toast).toContainText("25 USDC and 0.5 WETH");
  await expect(toast.locator(".token-badge")).toHaveCount(2);
});

for (const width of [390, 1280]) {
  test(`the payment notice stays put on scroll and opens Activity at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(fixture("dark=1"));
    const notice = page.locator(".payment-toast");
    await expect(notice).toBeVisible();
    const before = await notice.boundingBox();
    await page.evaluate(() => window.scrollBy(0, 450));
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(400);
    expect(await notice.boundingBox()).toEqual(before);
    await notice.getByRole("button", { name: /Activity/ }).click();
    await expect(page).toHaveURL(/#activity$/);
    await expect(notice).toHaveCount(0);
  });
}

test("only a deliberate sideways swipe dismisses a payment without opening Activity", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(fixture());
  const notice = page.locator(".payment-toast");
  const drag = (x: number, y: number, cancel = false) =>
    notice.evaluate(
      (target, { x, y, cancel }) => {
        for (const type of [
          "touchstart",
          "touchmove",
          cancel ? "touchcancel" : "touchend",
        ]) {
          const point = {
            clientX: 120 + (type === "touchstart" ? 0 : x),
            clientY: 400 + (type === "touchstart" ? 0 : y),
          };
          const event = Object.assign(
            new Event(type, { bubbles: true, cancelable: true }),
            {
              touches:
                type === "touchstart" || type === "touchmove" ? [point] : [],
              changedTouches: [point],
            },
          );
          target.dispatchEvent(event);
        }
      },
      { x, y, cancel },
    );
  await drag(70, 150);
  await drag(-28, 1);
  await drag(112, 4, true);
  await expect(notice).toBeVisible();
  await drag(-96, 4);
  await expect(notice).toHaveCount(0);
  await expect(page).not.toHaveURL(/#activity$/);
});
