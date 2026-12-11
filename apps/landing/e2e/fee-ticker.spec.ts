import { expect, test } from "@playwright/test";

const values = ".advantages-stats [data-fee-value]";

test("protocol fees tick down from 0.50% to 0% once the card is seen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  // Below the fold the figures wait at their starting point; screen readers always read 0%.
  await expect(page.locator(values)).toHaveText(["0.50%", "0.50%", "0.50%"]);
  await expect(
    page.locator(".advantages-stats dd .visually-hidden").first(),
  ).toHaveText("0%");

  const card = page.locator(".advantages-fees");
  const seen = await card.evaluate(
    (element) =>
      new Promise<string[]>((resolve) => {
        const first = element.querySelector("[data-fee-value]")!;
        const texts = new Set<string>();
        element.scrollIntoView({ block: "center", behavior: "instant" });
        const started = performance.now();
        const sample = () => {
          texts.add(first.textContent ?? "");
          if (performance.now() - started < 2500) requestAnimationFrame(sample);
          else resolve([...texts]);
        };
        requestAnimationFrame(sample);
      }),
  );
  expect(seen[0]).toBe("0.50%");
  expect(seen.at(-1)).toBe("0%");
  // It ticks through intermediate figures rather than jumping.
  expect(seen.length).toBeGreaterThan(5);
  await expect(page.locator(values)).toHaveText(["0%", "0%", "0%"]);
  await expect(page.locator(".advantages-stats")).not.toHaveClass(
    /is-ticking/,
  );
});

test("with reduced motion the fees read 0% from the start", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator(values)).toHaveText(["0%", "0%", "0%"]);
});

test("the section stays compact on desktop and readable on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const section = page.locator("#advantages");
  expect((await section.boundingBox())!.height).toBeLessThan(1100);
  // The heading keeps to two lines beside the tagline.
  const heading = page.locator("#advantages-title");
  const lineHeight = await heading.evaluate((element) =>
    parseFloat(getComputedStyle(element).lineHeight),
  );
  expect((await heading.boundingBox())!.height).toBeLessThan(lineHeight * 2.5);

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await section.evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
