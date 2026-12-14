import { expect, test } from "./fixtures/test";

/** A private-quote trade settling: the quote list and the dock (fixtures/rfq-progress.tsx). */
const fixture = (query = "") => `/e2e/fixtures/rfq-progress.html?${query}`;

test("a maker trade lists its settlement steps, and its quote reads accepted", async ({
  page,
}, testInfo) => {
  // The quote's own countdown ran out while the trade settles.
  await page.goto(fixture("expired=1"));
  const panel = page.getByRole("dialog", { name: "Swapping with a maker" });
  const steps = panel
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  await expect(steps).toHaveText([
    /^Proof generated, done14 s$/,
    /^Sent to the maker, done0\.4 s$/,
    /^Maker signed its side, done14 s$/,
    /^Confirmed on chain, in progressSettling privately… · \d+ s$/,
    /^5Private balance updated, waiting$/,
  ]);
  await expect(steps.nth(3)).toHaveAttribute("data-state", "running");
  // Neither the terms nor the list call the quote being taken expired.
  await expect(panel.getByText("Accepted")).toBeVisible();
  // "Accepted" is no length of time: its row is named "Quote", not "Quote valid for".
  const accepted = panel.locator(".swap-detail", { hasText: "Accepted" });
  await expect(accepted.locator("dt")).toHaveText("Quote");
  await expect(panel.getByText("Quote valid for")).toHaveCount(0);
  const quotes = page.getByRole("region", { name: "Private quotes" });
  await expect(quotes.getByText("Accepted")).toBeVisible();
  await expect(page.getByText("Expired")).toHaveCount(0);
  await expect(page.getByText("These quotes expired.")).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("rfq-progress-settling.png"),
  });
});

test("the settlement transaction is linked once it is found", async ({
  page,
}, testInfo) => {
  await page.goto(fixture("stage=confirmed"));
  const panel = page.getByRole("dialog", { name: "Swapping with a maker" });
  const steps = panel
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  await expect(steps.nth(3)).toHaveAttribute("data-state", "done");
  await expect(steps.nth(4)).toHaveAttribute("data-state", "running");
  await expect(panel.getByRole("link", { name: /^0x9e9e/ })).toHaveAttribute(
    "href",
    `https://sepolia.etherscan.io/tx/0x${"9e".repeat(32)}`,
  );
  await page.screenshot({
    path: testInfo.outputPath("rfq-progress-confirmed.png"),
  });
});

test("a quote that expires during proving marks the step it stopped at", async ({
  page,
}, testInfo) => {
  await page.goto(fixture("view=failed&stage=proving"));
  const panel = page.getByRole("dialog", { name: "Request status" });
  const steps = panel
    .getByRole("list", { name: "Steps" })
    .getByRole("listitem");
  await expect(steps.nth(0)).toHaveAttribute("data-state", "failed");
  await expect(steps.nth(0)).toContainText("Generating proof, failed");
  await expect(steps.nth(1)).toHaveAttribute("data-state", "waiting");
  await expect(panel.getByRole("alert")).toContainText(
    "The maker didn’t settle, so nothing was traded.",
  );
  await page.screenshot({
    path: testInfo.outputPath("rfq-progress-failed.png"),
  });
});
