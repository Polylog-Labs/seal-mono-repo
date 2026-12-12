import { expect, test } from "./fixtures/test";

/**
 * The Swap page's status panel glides to a new height when what it shows changes size, as the
 * landing page's action card does, rather than jumping. See src/smooth-height.ts.
 */
test("the swap status panel glides between heights", async ({ page }) => {
  await page.goto(
    `/e2e/fixtures/market-swap-status.html?t0=${Date.UTC(2026, 10, 26, 12, 0, 0)}`,
  );
  const modal = page.locator(".modal.swap-status-panel");
  await expect(modal).toBeVisible();
  // Settled in its dock beside the ticket first.
  await page.waitForTimeout(800);
  // Grow what the panel shows: its height animates instead of snapping.
  const animated = await modal.evaluate(async (element) => {
    const content = element.querySelector(".modal-content")!;
    const extra = document.createElement("div");
    extra.style.height = "120px";
    content.append(extra);
    await new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    );
    return element
      .getAnimations()
      .some((animation) =>
        (animation.effect as KeyframeEffect)
          .getKeyframes()
          .some((frame) => "height" in frame),
      );
  });
  expect(animated).toBe(true);
});
