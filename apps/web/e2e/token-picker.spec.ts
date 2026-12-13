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

test.describe("phone asset sheet", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  for (const [action, label] of [
    ["Swap", "Swap from"],
    ["Send", "Transfer asset"],
  ] as const)
    test(`${action} opens a thumb-sized list and keeps search still while filtering`, async ({
      page,
    }) => {
      await page.goto("/sandbox");
      await page
        .locator(".quick-actions")
        .getByRole("button", { name: action, exact: true })
        .tap();
      const trigger = page.getByRole("button", { name: label, exact: true });
      await trigger.tap();
      const sheet = page.getByRole("dialog", { name: label });
      const search = sheet.getByRole("textbox", { name: "Search assets" });
      await expect(search).toBeVisible();
      await expect(search).not.toBeFocused();
      await expect(sheet).toHaveCSS("width", "390px");
      await expect
        .poll(async () => {
          const rect = (await sheet.boundingBox())!;
          return Math.round(rect.y + rect.height);
        })
        .toBe(844);
      const asset = sheet.getByRole("option", { name: /USDT/ });
      await expect(asset).toBeInViewport();
      expect((await asset.boundingBox())!.height).toBeGreaterThanOrEqual(64);
      await expect(asset).toContainText("Tether USD");
      await expect(asset).toContainText("Available");
      await search.tap();
      // Simulate Safari reducing the visual viewport as its keyboard opens.
      await page.evaluate(() =>
        document.documentElement.style.setProperty("--keyboard-inset", "310px"),
      );
      const position = await search.boundingBox();
      await search.fill("no such token");
      await expect(sheet.getByRole("status")).toContainText("No assets match");
      expect(await search.boundingBox()).toEqual(position);
      await search.fill("usdt");
      await expect(sheet.getByRole("option")).toHaveCount(1);
      const bounds = (await asset.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(844 - 310);
      await asset.tap();
      await expect(sheet).toHaveCount(0);
      await expect(trigger).toContainText("USDT");
      await expect(trigger).toBeFocused();
      await page.evaluate(() =>
        document.documentElement.style.removeProperty("--keyboard-inset"),
      );
      await trigger.tap();
      await expect(search).toHaveValue("");
      await sheet.getByRole("button", { name: "Cancel" }).tap();
      await expect(sheet).toHaveCount(0);
      await expect(trigger).toContainText("USDT");
    });

  test("backdrop dismissal and rotation leave only one active picker", async ({
    page,
  }) => {
    await page.goto("/sandbox");
    await page
      .locator(".quick-actions")
      .getByRole("button", { name: "Swap", exact: true })
      .tap();
    const trigger = page.getByRole("button", { name: "Swap from" });
    await trigger.tap();
    const sheet = page.getByRole("dialog", { name: "Swap from" });
    await expect(sheet).toBeVisible();
    await page.touchscreen.tap(40, 40);
    await expect(sheet).toHaveCount(0);
    await trigger.tap();
    await sheet.locator(".token-menu-heading").evaluate((handle) => {
      for (const [name, y] of [
        ["touchstart", 100],
        ["touchmove", 180],
        ["touchend", 180],
      ] as const) {
        const event = new Event(name, { bubbles: true });
        const touches = [{ clientY: y, clientX: 100 }];
        Object.defineProperties(event, {
          touches: { value: name === "touchend" ? [] : touches },
          changedTouches: { value: touches },
        });
        handle.dispatchEvent(event);
      }
    });
    await expect(sheet).toHaveCount(0);
    await trigger.tap();
    const search = page.getByRole("textbox", { name: "Search assets" });
    await search.fill("usdt");
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(sheet).toHaveCount(0);
    await expect(search).toHaveValue("usdt");
    await expect(search).toBeFocused();
    await expect(page.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(search).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});
