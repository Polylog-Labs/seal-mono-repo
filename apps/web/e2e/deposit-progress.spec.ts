import { expect, test, type Page } from "./fixtures/test";

/** The docked deposit panel: `?view=` progress, failed or success (fixtures/deposit-progress.tsx). */
const fixture = (query: string) =>
  `/e2e/fixtures/deposit-progress.html?${query}`;
const dark = async (page: Page) => {
  await page.evaluate(() => localStorage.setItem("seal:appearance", "blue"));
  await page.reload();
};

test("a fee above 10% needs fresh consent even when a replacement quote costs the same", async ({
  page,
}) => {
  await page.goto(fixture("view=high-fee"));
  const accept = page.getByRole("checkbox", { name: /1\.036182 USDC.*10%/ });
  const sign = page.getByRole("button", { name: "Sign and shield" });
  await expect(sign).toBeDisabled();
  await accept.check();
  await expect(sign).toBeEnabled();
  await accept.uncheck();
  await expect(sign).toBeDisabled();
  await accept.check();
  await sign.click();
  await expect(accept).not.toBeChecked();
  await expect(sign).toBeDisabled();
});

test("a sponsored deposit lists its stages, and the running one says what is happening", async ({
  page,
}) => {
  await page.goto(fixture("stage=send"));
  const panel = page.getByRole("dialog", { name: "Shielding funds" });
  await expect(panel).toHaveCSS("background-image", "none");
  await expect(panel).toHaveCSS("box-shadow", "none");
  const steps = panel
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  await expect(steps).toHaveText([
    /^Signed in your wallet, done$/,
    /^Sent to the intent service, done$/,
    /^Picked up by the intent service, done$/,
    /^Transaction sent, in progress.*about to send it\.$/,
    /^5Confirmed on chain, waiting$/,
    /^6Private balance updated, waiting$/,
  ]);
  await expect(steps.nth(3)).toHaveAttribute("data-state", "running");
});

test("a wallet deposit lists approval, the deposit, confirmation and the balance", async ({
  page,
}) => {
  await page.goto(fixture("kind=wallet&stage=confirm"));
  const steps = page.getByRole("list", { name: "Steps" }).getByRole("listitem");
  await expect(steps).toHaveText([
    /^Token approved, done$/,
    /^Deposit sent from your wallet, done$/,
    /^Confirmed on chain, in progress/,
    /^4Private balance updated, waiting$/,
  ]);
});

test("a deposit that fails marks the stage it stopped at, beside the error", async ({
  page,
}) => {
  await page.goto(fixture("view=failed&stage=pickup"));
  const panel = page.getByRole("dialog", { name: "Request status" });
  const steps = panel
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  await expect(steps.nth(1)).toHaveAttribute("data-state", "done");
  await expect(steps.nth(2)).toHaveAttribute("data-state", "failed");
  await expect(steps.nth(2)).toContainText(
    "Picked up by the intent service, failed",
  );
  await expect(steps.nth(3)).toHaveAttribute("data-state", "waiting");
  await expect(panel.getByRole("alert")).toContainText(
    "The intent service did not execute this deposit.",
  );
});

for (const theme of ["light", "dark"] as const)
  test(`the deposit receipt's countdown bar clears its check mark at every width (${theme})`, async ({
    page,
  }) => {
    await page.goto(fixture("view=success"));
    if (theme === "dark") await dark(page);
    const panel = page.getByRole("dialog", { name: "Shielding complete" });
    const title = panel.getByRole("heading", { name: "Shielding complete" });
    const timer = panel.locator(".transaction-completion-timer");
    const icon = panel.locator(".transaction-completion-icon");
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(timer).toBeVisible();
      const [heading, bar, check] = await Promise.all(
        [title, timer, icon].map(async (part) => (await part.boundingBox())!),
      );
      // Title, then the bar, then the check mark: none of them touch.
      expect(bar.y, `bar below the title at ${width}px`).toBeGreaterThanOrEqual(
        heading.y + heading.height,
      );
      expect(
        check.y - (bar.y + bar.height),
        `room between the bar and the check mark at ${width}px`,
      ).toBeGreaterThanOrEqual(12);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    }
  });
