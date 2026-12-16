import { expect, test } from "./fixtures/test";

const fixture = "/e2e/fixtures/transfer-presentation.html";

test("Send orders funded assets by USD value and retains unpriced assets", async ({
  page,
}) => {
  await page.goto(fixture);
  const asset = page.getByRole("button", { name: "Transfer asset" });
  await expect(asset).toContainText("WBTC");
  await asset.click();
  const options = page
    .getByRole("listbox", { name: "Transfer asset" })
    .getByRole("option");
  await expect(options).toHaveCount(3);
  for (const [index, symbol] of ["WBTC", "USDC", "DAI"].entries())
    await expect(options.nth(index)).toContainText(symbol);
});

for (const mode of ["payment", "claim"]) {
  test(`copies the complete ${mode} link from a narrow receipt`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`${fixture}?mode=${mode}`);
    const dialog = page.getByRole("dialog", { name: "Payment sent" });
    const field = dialog.getByRole("textbox", { name: "Payment link" });
    await expect(field).toBeVisible();
    const original = await field.inputValue();
    await dialog.getByRole("button", { name: "Copy link" }).click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(original);
    expect(new URL(copied).hash).toBe(`#${mode}=${"Aa9_-".repeat(900)}`);
    const receipt = dialog.locator(".transaction-payment-link");
    expect(
      await receipt.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    if (mode === "payment" && process.env.SEAL_UX_SHOTS)
      await page.screenshot({
        path: `${process.env.SEAL_UX_SHOTS}/payment-link-mobile.png`,
      });
  });
}

test("a payment no link carries is offered as its file on the receipt", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(`${fixture}?mode=file`);
  const dialog = page.getByRole("dialog", { name: "Payment sent" });
  await expect(dialog.getByRole("button", { name: "Copy link" })).toHaveCount(
    0,
  );
  await expect(dialog).toContainText("Open a transfer");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download payment file" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe(
    "seal-transfer-Payment-2026-12-04.sealpayment",
  );
  const path = await saved.path();
  const { readFile } = await import("node:fs/promises");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    version: 1,
    payload: "0x01",
  });
});

test("a receipt beside the send card is as tall as what it shows, with a plain edge", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${fixture}?mode=docked`);
  const dialog = page.getByRole("dialog", { name: "Payment sent" });
  await expect(dialog.locator(".transaction-completion")).toBeVisible();
  const gaps = await dialog.evaluate((element) => {
    const at = (selector: string) =>
      element.querySelector(selector)!.getBoundingClientRect();
    return {
      above:
        at(".transaction-completion-icon").top - at(".modal-header").bottom,
      below:
        element.getBoundingClientRect().bottom -
        element
          .querySelector(".transaction-completion")!
          .lastElementChild!.getBoundingClientRect().bottom,
      edge: getComputedStyle(element).backgroundImage,
    };
  });
  expect(gaps.above).toBeLessThan(60);
  expect(gaps.below).toBeLessThan(60);
  expect(gaps.edge).toBe("none");
  await page.screenshot({
    path: testInfo.outputPath("receipt-docked.png"),
    fullPage: true,
  });
});
