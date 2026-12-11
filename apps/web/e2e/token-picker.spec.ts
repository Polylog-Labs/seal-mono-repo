import { expect, test, type Locator, type Page } from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { openPage } from "./fixtures/account-setup";

/**
 * One asset picker everywhere: the swap ticket's lists the tokens held first, by value, with what
 * each can use (as the Transfers card's does), then every other token under "All tokens"; and its
 * search is one rounded, filled field.
 */
const shots = process.env.SEAL_TOKEN_PICKER_SHOTS;
if (process.env.SEAL_TOKEN_PICKER_DARK) test.use({ colorScheme: "dark" });

/** Each option's symbol and its Available amount, if any, in order. */
async function listed(listbox: Locator) {
  return listbox.getByRole("option").evaluateAll((options) =>
    options.map((option) => {
      const symbol = option.querySelector(".token-option-name strong")
        ?.firstChild?.textContent;
      const available = option.querySelector(
        ".token-select-balance strong",
      )?.textContent;
      return available ? `${symbol} · ${available}` : `${symbol}`;
    }),
  );
}

/** The search field is a pill: its corners are at least half its height. */
async function expectPill(page: Page) {
  const search = page.locator(".token-search");
  const { radius, height, inner } = await search.evaluate((label) => {
    const style = getComputedStyle(label);
    const input = getComputedStyle(label.querySelector("input")!);
    return {
      radius: parseFloat(style.borderTopLeftRadius),
      height: label.getBoundingClientRect().height,
      inner: {
        border: input.borderTopWidth,
        background: input.backgroundColor,
      },
    };
  });
  expect(radius >= height / 2 || radius >= 999).toBe(true);
  // No box inside the box: the input itself has no border or fill.
  expect(inner.border).toBe("0px");
  expect(inner.background).toBe("rgba(0, 0, 0, 0)");
  // The icon sits inside it, on the left of the text.
  const icon = (await search.locator("svg").boundingBox())!;
  const input = (await search.locator("input").boundingBox())!;
  const box = (await search.boundingBox())!;
  expect(icon.x).toBeGreaterThan(box.x);
  expect(icon.x + icon.width).toBeLessThanOrEqual(input.x);
}

test("the swap picker lists the tokens held by value, with their amounts, then all the others", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/e2e/fixtures/token-picker.tsx";
    const fixture = await import(/* @vite-ignore */ path);
    await fixture.mountTokenPicker();
  });
  await page.getByRole("button", { name: "Swap from" }).click();
  const listbox = page.getByRole("listbox", { name: "Swap from" });
  await expect(listbox).toBeVisible();
  expect(await listed(listbox)).toEqual([
    "WETH · 0.5 WETH",
    "DAI · 30 DAI",
    "USDC · 25 USDC",
    "USDT",
    "WBTC",
    "wstETH",
  ]);
  // The held ones, then a heading, then the rest: none of them says "Available 0".
  await expect(
    listbox.getByRole("group", { name: "Your tokens" }).getByRole("option"),
  ).toHaveCount(3);
  const rest = listbox.getByRole("group", { name: "All tokens" });
  await expect(rest.getByRole("option")).toHaveCount(3);
  await expect(rest).not.toContainText("Available");
  const divider = (await listbox.getByText("All tokens").boundingBox())!;
  const lastHeld = (await listbox
    .getByRole("option", { name: /USDC/ })
    .boundingBox())!;
  expect(divider.y).toBeGreaterThanOrEqual(lastHeld.y + lastHeld.height - 1);
  await expectPill(page);
  if (shots)
    await page
      .locator(".searchable-token-menu")
      .screenshot({ path: `${shots}/swap-picker.png` });
  // Search filters both parts; the heading goes when nothing under it matches.
  await page.getByRole("textbox", { name: "Search assets" }).fill("eth");
  expect(await listed(listbox)).toEqual(["WETH · 0.5 WETH", "USDT", "wstETH"]);
  await page.getByRole("textbox", { name: "Search assets" }).fill("dai");
  expect(await listed(listbox)).toEqual(["DAI · 30 DAI"]);
  await expect(listbox.getByText("All tokens")).toHaveCount(0);
  // The buy side lists the same way, without the token sold.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Swap to" }).click();
  expect(await listed(page.getByRole("listbox", { name: "Swap to" }))).toEqual([
    "WETH · 0.5 WETH",
    "DAI · 30 DAI",
    "USDT",
    "WBTC",
    "wstETH",
  ]);
});

for (const width of [1280, 390])
  test(`in the app, the Swap ticket's picker starts with the token held at ${width}px, and its search is a pill that filters`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: width < 760 ? 844 : 900 });
    await fundedAccount(page);
    await openPage(page, "Swap");
    const ticket = page.locator(".swap-page-ticket");
    await ticket.getByRole("button", { name: "Swap from" }).click();
    const listbox = page.getByRole("listbox", { name: "Swap from" });
    await expect(listbox).toBeVisible();
    // 25 USDC: first, with its amount; then every other token, with none.
    await expect
      .poll(() => listed(listbox))
      .toEqual(expect.arrayContaining(["USDC · 25 USDC"]));
    const all = await listed(listbox);
    expect(all[0]).toBe("USDC · 25 USDC");
    expect(all.length).toBeGreaterThan(2);
    expect(all.slice(1).every((item) => !item.includes(" · "))).toBe(true);
    await expect(listbox.getByText("All tokens")).toBeVisible();
    await expectPill(page);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
    if (shots)
      await page.screenshot({
        path: `${shots}/swap-picker-app-${width}.png`,
      });
    const search = page.getByRole("textbox", { name: "Search assets" });
    await search.fill("tether");
    expect(await listed(listbox)).toEqual(["USDT"]);
    // Focus shows a ring around the whole pill.
    const ring = await page
      .locator(".token-search")
      .evaluate((label) => getComputedStyle(label).boxShadow);
    expect(ring).not.toBe("none");
  });
