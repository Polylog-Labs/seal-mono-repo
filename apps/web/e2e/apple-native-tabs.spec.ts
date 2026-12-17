import { expect, test } from "./fixtures/test";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { fundedAccount } from "./fixtures/phone-reviews";

test("UIKit and the iPhone shell share selection and reserve one bar @ios", async ({
  page,
}) => {
  await mockAppleBridge(page);
  await fundedAccount(page);
  await expect(page.getByTestId("asset-USDC")).toBeVisible();
  const tabs = page.locator(".mobile-nav");
  await expect(tabs).toBeVisible();
  await page.evaluate(() => {
    const root = document.documentElement;
    const sealTabs = {
      async postMessage(state: { tabs?: string[]; selected?: number }) {
        if (root.hasAttribute("data-fail")) throw new Error("Disconnected");
        if (!state.tabs) return 0;
        root.dataset.selection = state.tabs[state.selected!];
        return 91;
      },
    };
    Object.defineProperty(window, "webkit", {
      value: { messageHandlers: { sealTabs } },
    });
    window.dispatchEvent(new Event("seal-tabs-ready"));
  });

  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-selection", "Overview");
  await expect(tabs).toBeHidden();
  await expect(root).toHaveCSS("--ios-tab-height", "91px");
  await expect(root).toHaveCSS("scroll-padding-bottom", "111px");
  await root.evaluate((el) => (el.dataset.keyboard = "open"));
  await expect(root).toHaveCSS("--ios-tab-height", "");
  await root.evaluate((el) => el.removeAttribute("data-keyboard"));
  await expect(root).toHaveCSS("--ios-tab-height", "91px");
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("seal-tab", { detail: 2 })),
  );
  await expect(root).toHaveAttribute("data-selection", "Activity");
  await expect(page.locator(".account-activity-list")).toBeVisible();

  // A failed native update restores the web controls and their own inset.
  await page.evaluate(() => {
    document.documentElement.dataset.fail = "";
    window.dispatchEvent(new Event("seal-tabs-ready"));
  });
  await expect(tabs).toBeVisible();
  await expect(root).toHaveCSS("--ios-tab-height", "");
  await tabs.getByRole("button", { name: "Overview" }).click();
  await expect(page.getByTestId("asset-USDC")).toBeVisible();
});
