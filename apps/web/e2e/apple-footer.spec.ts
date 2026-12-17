import { expect, test, type Page } from "./fixtures/test";
import { lockAccount, shot } from "./fixtures/account-setup";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { fundedAccount } from "./fixtures/phone-reviews";

async function desktopFooter(page: Page) {
  const footer = page.locator("main > footer");
  await expect(footer).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  const geometry = await footer.evaluate((el) => {
    const center = (box: DOMRect) => box.top + box.height / 2;
    const settings = document.querySelector(".mac-settings .nav-item");
    const resources = el.querySelector("nav")!.getBoundingClientRect();
    return {
      end:
        document.documentElement.scrollHeight -
        scrollY -
        el.getBoundingClientRect().bottom,
      inset: el.getBoundingClientRect().bottom - resources.bottom,
      aligned:
        settings &&
        center(settings.getBoundingClientRect()) - center(resources),
    };
  });
  expect(Math.abs(geometry.end)).toBeLessThanOrEqual(1);
  expect(geometry.inset).toBeLessThanOrEqual(10);
  if (geometry.aligned !== null)
    expect(Math.abs(geometry.aligned)).toBeLessThanOrEqual(1);
}

test("the desktop footer follows long content and aligns with Settings when locked", async ({
  page,
}, info) => {
  test.skip(info.project.name === "iPhone");
  if (info.project.name === "macOS") await mockAppleBridge(page);
  await page.setViewportSize({ width: 1263, height: 824 });
  await fundedAccount(page);
  await expect(page.getByTestId("asset-USDC")).toBeVisible();
  const footer = page.locator("main > footer");
  await expect(footer).not.toBeInViewport();
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect(footer).toBeInViewport();
  await desktopFooter(page);
  await lockAccount(page);
  await expect(page.getByText("Balance locked", { exact: true })).toBeVisible();
  await expect(footer).toBeInViewport();
  await desktopFooter(page);
  await shot(page, info.project.name + "-Footer");
});

test("the phone tab bar keeps its platform inset before and after scrolling @phone", async ({
  page,
}, info) => {
  if (info.project.name === "iPhone") await mockAppleBridge(page);
  await fundedAccount(page);
  await expect(page.getByTestId("asset-USDC")).toBeVisible();
  await expect(page.locator("main > footer")).toBeHidden();
  const tabs = page.locator(".mobile-nav");
  await expect(tabs).toBeVisible();
  const ios = info.project.name === "iPhone";
  if (ios) {
    // WebKit falls back to the same capsule until UIKit acknowledges the bar.
    const shape = await tabs.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return {
        width: innerWidth - box.width,
        height: box.height,
        radius: parseFloat(getComputedStyle(el).borderRadius),
      };
    });
    expect(shape.width).toBe(32);
    expect(shape.height).toBe(64);
    const tab = tabs.getByRole("button").first();
    await expect(tab.locator("svg")).toHaveCSS("width", "19px");
    expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(shape.radius).toBeGreaterThanOrEqual(shape.height / 2);
    const header = await page.locator(".topbar.topnav").evaluate((el) => {
      const material = getComputedStyle(el, "::before");
      return [
        material.backgroundImage,
        material.maskImage,
        material.backdropFilter,
      ];
    });
    expect(header[0]).toContain("linear-gradient");
    expect(header[1]).toContain("linear-gradient");
    expect(header[2]).toContain("blur(");
  }
  const inset = () =>
    tabs.evaluate((el) => innerHeight - el.getBoundingClientRect().bottom);
  expect(await inset()).toBeCloseTo(ios ? 12 : 0, 0);
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  expect(await inset()).toBeCloseTo(ios ? 12 : 0, 0);
});
