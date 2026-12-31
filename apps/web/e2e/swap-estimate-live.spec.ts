import { expect, test } from "./fixtures/test";

test.skip(
  process.env.SEAL_NATIVE_SWAP_UI !== "1",
  "Requires a native fork web fixture.",
);

test("swap page quotes native routes before unlocking a private account", async ({
  page,
}) => {
  // First visits to Overview show account setup instead of the app navigation.
  await page.goto("/?page=status");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Swap", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Swap", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Swap to", exact: true }).click();
  await page.getByRole("textbox", { name: "Search assets" }).fill("WETH");
  await page.getByRole("option", { name: /^WETH / }).click();
  const input = page.getByLabel("Swap amount", { exact: true });
  const output = page.getByLabel("Estimated swap output", { exact: true });
  await input.fill("100");
  const amount = async () =>
    Number((await output.innerText()).replaceAll(",", ""));
  await expect.poll(amount).toBeGreaterThan(0);
  const first = await amount();
  await expect(page.getByText(/Demo estimate/)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await input.fill("200");
  await expect.poll(amount).toBeGreaterThan(first);
  await page
    .getByRole("button", { name: "Reverse swap direction", exact: true })
    .click();
  await expect(input).toHaveValue("");
  await expect(output).toHaveText("0");
  await expect(
    page.getByRole("button", { name: "Review swap", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Open account", exact: true }),
  ).toBeEnabled();
});
