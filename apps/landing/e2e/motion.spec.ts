import { expect, test } from "@playwright/test";

test("comparison rows reveal once, stay visible on return, and navigation follows sections", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const rows = page.locator(".private-account dl > div");
  await expect(rows.first()).toHaveCSS("opacity", "0");
  const frames = await rows.first().evaluate(
    (row) =>
      new Promise<number[]>((resolve) => {
        const frames: number[] = [];
        window.scrollTo({
          top: row.getBoundingClientRect().top + scrollY - innerHeight + 80,
          behavior: "instant",
        });
        const started = performance.now();
        const sample = () => {
          frames.push(Number(getComputedStyle(row).opacity));
          if (performance.now() - started < 1000) requestAnimationFrame(sample);
          else resolve(frames);
        };
        requestAnimationFrame(sample);
      }),
  );
  expect(frames.some((opacity) => opacity > 0 && opacity < 1)).toBe(true);
  await expect(rows.first()).toHaveCSS("opacity", "1");
  // Rows below the viewport must still be waiting for their own visible reveal.
  await expect(rows.last()).toHaveCSS("opacity", "0");
  await rows.last().scrollIntoViewIfNeeded();
  for (const row of await rows.all())
    await expect(row).toHaveCSS("opacity", "1");
  await page.locator("#trading").scrollIntoViewIfNeeded();
  await rows.first().scrollIntoViewIfNeeded();
  for (const row of await rows.all())
    await expect(row).toHaveCSS("opacity", "1");
  const nav = page.getByRole("navigation", {
    name: "Main navigation",
    exact: true,
  });
  for (const width of [1440, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [name, id] of [
      ["Trade", "trading"],
      ["Build", "build"],
      ["How it works", "how-it-works"],
      ["About", "why-seal"],
    ]) {
      const link = nav.getByRole("link", { name, exact: true });
      await link.click();
      await expect(link).toHaveAttribute("aria-current", "location");
      await expect
        .poll(async () =>
          page.evaluate((id) => {
            const content = document.querySelector(`#${id} .section-intro`)!;
            const header = document.querySelector(".site-header")!;
            return Math.abs(
              content.getBoundingClientRect().top -
                header.getBoundingClientRect().bottom -
                24,
            );
          }, id),
        )
        .toBeLessThan(1);
    }
  }
  const header = page.locator(".site-header");
  await expect(header.getByRole("link", { name: /Go to app/ })).toHaveCSS(
    "min-height",
    "36px",
  );
});

test("reduced motion shows all comparison content immediately", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator(".reveal-pending")).toHaveCount(0);
  for (const row of await page.locator(".private-account dl > div").all())
    await expect(row).toHaveCSS("opacity", "1");
});

test("card edge follows the pointer without disturbing input and respects reduced motion", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  const card = page.getByRole("region", { name: "Private account actions" });
  const amount = card.getByRole("textbox", { name: "Amount", exact: true });
  await amount.fill("25.5");
  const bounds = (await card.boundingBox())!;
  const background = () =>
    card.evaluate((element) => getComputedStyle(element).backgroundImage);
  // Mouse coordinates are rounded to CSS pixels while the card can sit on a fraction.
  const angleFrom = async (target: number) => {
    const match = (await background()).match(/from ([\d.]+)deg/);
    return match ? Math.abs(Number(match[1]) - target) : Infinity;
  };
  await page.mouse.move(
    bounds.x + bounds.width + 20,
    bounds.y + bounds.height / 2 - bounds.width / 2 - 20,
  );
  await expect.poll(() => angleFrom(45)).toBeLessThan(0.5);
  await page.mouse.move(
    bounds.x + bounds.width + 20,
    bounds.y + bounds.height / 2,
  );
  await expect.poll(() => angleFrom(90)).toBeLessThan(0.5);
  await expect(amount).toHaveValue("25.5");
  await expect(amount).toBeFocused();
  expect(await card.boundingBox()).toEqual(bounds);

  // Enabling reduced motion restores a stationary border and preserves focus.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const stationary = await background();
  await page.mouse.move(bounds.x + 10, bounds.y + 10);
  await page.waitForTimeout(150);
  expect(await background()).toBe(stationary);
  await expect(amount).toBeFocused();
});

for (const width of [390, 1440]) {
  test(`action card is visible before JavaScript and never disappears on startup at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/main.ts", async (route) => {
      await ready;
      await route.continue();
    });
    await page.goto("/", { waitUntil: "commit" });
    const card = page.getByRole("region", { name: "Private account actions" });
    await expect(card).toBeVisible();
    await expect(card.getByRole("tab")).toHaveText([
      "Deposit",
      "Withdraw",
      "Send",
      "Swap",
    ]);
    // The module is held, so wait for the static page's styles before measuring it.
    await page.waitForFunction(() =>
      [
        ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
      ].every((link) => link.sheet !== null),
    );
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const before = await card.boundingBox();
    const input = card.getByRole("textbox", { name: "Amount", exact: true });
    await input.fill("25.5");
    await page.evaluate(() => {
      (window as any).initialCardFrames = [];
      const started = performance.now();
      const sample = () => {
        const card = document.querySelector(".landing-action-card");
        const rect = card?.getBoundingClientRect();
        (window as any).initialCardFrames.push({
          present: Boolean(card),
          opacity: card ? getComputedStyle(card).opacity : "0",
          width: rect?.width,
          height: rect?.height,
        });
        if (performance.now() - started < 1500) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    release();
    await expect(page.locator("[data-initial-action-card]")).toHaveCount(0);
    await expect(input).toHaveValue("25.5");
    await expect(input).toBeFocused();
    const after = await card.boundingBox();
    for (const key of ["width", "height", "x", "y"] as const)
      expect(Math.abs(after![key] - before![key]), key).toBeLessThan(1);
    const frames = await page.evaluate(() => (window as any).initialCardFrames);
    expect(frames.length).toBeGreaterThan(0);
    expect(
      frames.every(
        (frame: any) =>
          frame.present &&
          frame.opacity === "1" &&
          Math.abs(frame.height - before!.height) < 1,
      ),
    ).toBe(true);
    await card.getByRole("tab", { name: "Send", exact: true }).click();
    await expect(
      card.getByRole("textbox", { name: "Recipient’s SEAL address" }),
    ).toBeVisible();
  });
}
