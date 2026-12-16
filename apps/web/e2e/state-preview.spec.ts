import { expect, test } from "./fixtures/test";
import { navigateMobile } from "./mobile-navigation";
import { serveSwapQuotes } from "./swap-quote-fixture";

for (const width of [1440, 390]) {
  test(`sandbox previews all action states without wallet or account writes at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(() => {
      (window as any).__walletCalls = [];
      Object.defineProperty(window, "ethereum", {
        value: {
          request: ({ method }: { method: string }) => {
            (window as any).__walletCalls.push(method);
            throw new Error("Preview cannot request a wallet");
          },
        },
      });
    });
    await page.route("**/api/market?*", (route) =>
      route.fulfill({ json: { rates: [], prices: {} } }),
    );
    await serveSwapQuotes(page);
    await page.goto("/sandbox");
    await expect(
      page.getByRole("button", { name: "Preview UI states", exact: true }),
    ).toHaveCount(0);
    if (width < 760) await navigateMobile(page, "Settings");
    else
      await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", { name: "Preview UI states", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Preview UI states" });
    await expect(
      dialog.getByRole("heading", { name: "Transfer complete" }),
    ).toBeVisible();
    const mascot = dialog.getByRole("img", {
      name: "Two seals making a private transfer",
    });
    await expect(mascot).toBeVisible();
    expect((await mascot.boundingBox())!.width).toBeGreaterThan(240);
    const account = await page.evaluate(() =>
      Object.fromEntries(
        Object.entries(localStorage).filter(([key]) =>
          key.startsWith("seal:demo-account"),
        ),
      ),
    );
    await page.screenshot({
      path: `/tmp/seal-preview-${width}.png`,
      animations: "disabled",
    });
    const flow = dialog.getByRole("combobox", { name: "Flow", exact: true });
    const state = dialog.getByRole("combobox", { name: "State", exact: true });
    for (const value of [
      "balance",
      "walletBalance",
      "send",
      "deposit",
      "withdraw",
      "claim",
      "reclaim",
      "combine",
      "swap",
      "receive",
      "request",
      "sync",
      "backup",
    ]) {
      await flow.selectOption(value);
      const options = await state
        .locator("option")
        .evaluateAll((items) =>
          items.map((item) => (item as HTMLOptionElement).value),
        );
      for (const option of options) {
        await state.selectOption(option);
        await expect(
          dialog.getByRole("region", { name: "UI state preview" }),
        ).toBeVisible();
        if (
          (option === "wallet" || option === "relayer") &&
          value !== "deposit"
        )
          await expect(
            dialog.getByRole("progressbar", { name: "Submitting transaction" }),
          ).toBeVisible();
        if (option === "pending" && !["backup", "deposit"].includes(value))
          await expect(dialog.locator(".submission-transaction")).toContainText(
            "0xabab",
          );
        if (value === "balance" && option === "empty")
          await expect(dialog.getByTestId("private-balance")).toContainText(
            "$0.00",
          );
        if (value === "deposit" && option === "pending")
          await expect(dialog.locator(".deposit-progress")).toContainText(
            "Pending deposit",
          );
        if (value === "receive" && option === "ready")
          await expect(
            dialog.getByRole("button", { name: /Claim/ }),
          ).toBeVisible();
        if (option === "file" && value === "send")
          await expect(
            dialog.locator(".transfer-file-details"),
          ).toHaveAttribute("open", "");
        if (option === "fallback" && value === "sync") {
          const sync = dialog.getByRole("region", {
            name: "Transfer synchronization",
          });
          await expect(sync).toHaveAttribute("data-phase", "ready");
          await expect(sync.getByRole("status")).toHaveText(
            "Blockchain scanned",
          );
          await expect(sync).toContainText(
            "Automatic delivery will retry in the background.",
          );
          await expect(dialog.getByRole("alert")).toHaveCount(0);
        }
        const overflow = await dialog.evaluate(
          (el) => el.scrollWidth > el.clientWidth + 1,
        );
        expect(overflow, `${value}/${option} overflows`).toBe(false);
      }
    }
    expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual(
      [],
    );
    expect(
      await page.evaluate(() =>
        Object.fromEntries(
          Object.entries(localStorage).filter(([key]) =>
            key.startsWith("seal:demo-account"),
          ),
        ),
      ),
    ).toEqual(account);
    await dialog
      .getByRole("button", {
        name: width <= 760 ? "Back" : "Close dialog",
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Preview UI states", exact: true }),
    ).toBeFocused();
  });
}
