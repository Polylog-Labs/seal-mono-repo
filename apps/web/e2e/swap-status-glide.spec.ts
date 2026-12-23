import { expect, test } from "./fixtures/test";

for (const width of [390, 820, 1280]) {
  test(`the swap panel changes height without resizing its contents at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.addInitScript(() => {
      window.addEventListener("error", (event) => {
        if (event.message.includes("ResizeObserver loop"))
          document.documentElement.dataset.resizeLoop = "true";
      });
    });
    // Keep the countdown from changing stages while measuring the panel.
    await page.clock.setFixedTime(new Date(Date.UTC(2026, 10, 26, 12)));
    await page.goto("/e2e/fixtures/market-swap-status.html");
    const modal = page.locator(".modal.swap-status-panel");
    await expect(modal).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    // A full-screen phone page scrolls at its natural size. Only the
    // standalone desktop card needs to animate between heights.
    if (width <= 760) {
      await expect(modal.locator(".panel-page-bar")).toBeVisible();
      const phone = await modal.evaluate(async (node) => {
        const content = node.querySelector(".modal-content")!;
        const before = content.getBoundingClientRect().height;
        const extra = document.createElement("div");
        extra.style.cssText = "height: 120px; flex: none";
        content.append(extra);
        await new Promise(requestAnimationFrame);
        return {
          delta: content.getBoundingClientRect().height - before,
          moving: node
            .getAnimations()
            .some((a) =>
              (a.effect as KeyframeEffect)
                .getKeyframes()
                .some((f) => "height" in f),
            ),
        };
      });
      expect(phone.delta).toBeGreaterThanOrEqual(120);
      expect(phone.moving).toBe(false);
      await expect(page.locator("html")).not.toHaveAttribute(
        "data-resize-loop",
        "true",
      );
      return;
    }
    const result = await modal.evaluate(async (element) => {
      const content = element.querySelector(".modal-content")!;
      const frame = () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      const height = () => element.getBoundingClientRect().height;
      const glide = () =>
        element
          .getAnimations()
          .find((animation) =>
            (animation.effect as KeyframeEffect)
              .getKeyframes()
              .some((frame) => "height" in frame),
          );
      await frame();
      await glide()?.finished.catch(() => {});
      const before = height();
      const extra = document.createElement("div");
      extra.dataset.resizeProbe = "";
      extra.style.cssText = "height: 120px; flex: none";
      content.append(extra);
      await Promise.resolve();
      // A height animation can exist even when a CSS rule overrides it.
      if (!glide()) await frame();
      const animation = glide();
      // A phone uses a page, not the resizable side dock. Its content
      // should take its natural height without animating the page.
      if (element.parentElement?.hasAttribute("data-page")) {
        if (animation) throw new Error("Unexpected page height animation");
        return { before, during: undefined, after: height() };
      }
      if (!animation)
        throw new Error("No height animation after the size changed");
      animation.pause();
      animation.currentTime =
        Number(animation.effect!.getComputedTiming().endTime) / 4;
      const during = height();
      animation.finish();
      await frame();
      const after = height();
      return { before, during, after };
    });
    if (width === 390) {
      expect(result.during).toBeUndefined();
    } else {
      expect(result.during).toBeGreaterThan(result.before);
      expect(result.during).toBeLessThan(result.after);
    }
    expect(result.after - result.before).toBeCloseTo(120, 0);
    // The next change must snap to its natural height on the very first
    // frame, even when Reduce Motion is enabled while the panel is open.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reduced = await modal.evaluate(async (node) => {
      node.querySelector("[data-resize-probe]")!.remove();
      await new Promise(requestAnimationFrame);
      return {
        height: node.getBoundingClientRect().height,
        moving: node
          .getAnimations()
          .some((animation) =>
            (animation.effect as KeyframeEffect)
              .getKeyframes()
              .some((frame) => "height" in frame),
          ),
      };
    });
    expect(reduced.moving).toBe(false);
    expect(reduced.height).toBeCloseTo(result.before, 0);
    expect(
      await page.locator("html").getAttribute("data-resize-loop"),
    ).toBeNull();
  });
}
