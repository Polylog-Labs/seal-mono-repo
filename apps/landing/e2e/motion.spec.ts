import { expect, test } from "@playwright/test";

test("navigation recovers when the stylesheet arrives after the module", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    // WebKit can still report the initial scroll padding while loading the CSS.
    document.addEventListener("readystatechange", () => {
      if (document.readyState === "interactive")
        document.documentElement.style.scrollPaddingTop = "auto";
    });
    window.addEventListener("load", () =>
      document.documentElement.style.removeProperty("scroll-padding-top"),
    );
  });
  await page.goto("/");
  const trade = page.locator('.landing-nav a[href="#trading"]');
  await trade.click();
  expect(errors).toEqual([]);
  await expect(trade).toHaveAttribute("aria-current", "location");
});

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
      ["Agents", "agents"],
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

test("only the SEAL figures encrypt once, and either perspective can be revisited", async ({
  page,
}) => {
  await page.goto("/");
  const section = page.locator("#why-seal");
  const world = section.getByRole("radio", { name: "What the world sees" });
  const owner = section.getByRole("radio", { name: "What you see" });
  await expect(world).toBeChecked();
  const wallet = section.locator(".public-account .account-amount");
  const seal = section.locator(".private-account");
  const values = seal.locator(".account-amount");
  const example = [
    "$183,422.00",
    "+10,000 USDC",
    "−500 USDC",
    "24.8 ETH → USDC",
    "3× LONG ETH",
  ];
  const masked = [
    "$••••••.••",
    "••••• ••••",
    "••• ••••",
    "••.• ••• → ••••",
    "3× LONG ETH",
  ];
  await expect(wallet).toHaveText(example);
  await seal.evaluate((card) =>
    card.scrollIntoView({ behavior: "instant", block: "center" }),
  );
  await expect(values).toHaveText(example);
  await expect(seal.locator("[data-scrambling]").first()).toBeVisible();
  await expect(wallet).toHaveText(example);
  await expect(seal).toHaveAttribute("data-locked", "");
  await expect(values).toHaveText(masked);
  await expect(seal).toContainText("No account shown");

  await page.locator("#trading").scrollIntoViewIfNeeded();
  await seal.scrollIntoViewIfNeeded();
  await world.focus();
  await page.keyboard.press("ArrowRight");
  await expect(owner).toBeChecked();
  await expect(values).toHaveText(example);
  await world.check();
  await expect(values).toHaveText(masked);
  await expect(wallet).toHaveText(example);
});

test("reduced motion shows all comparison content immediately", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator(".reveal-pending")).toHaveCount(0);
  for (const row of await page.locator(".private-account dl > div").all())
    await expect(row).toHaveCSS("opacity", "1");
  const balance = page.locator(
    ".private-account .wallet-balance .account-amount",
  );
  await expect(balance).toHaveText("$••••••.••");
  await page.getByRole("radio", { name: "What you see" }).check();
  expect(await balance.textContent()).toBe("$183,422.00");
  await page.getByRole("radio", { name: "What the world sees" }).check();
  expect(await balance.textContent()).toBe("$••••••.••");
});

test("small screens keep amounts legible and both accounts aligned", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 320, height: 740 });
  for (const path of ["/", "/ru", "/ja"]) {
    await page.goto(path);
    await expect(page.locator(".account-view")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const input = page.locator("#landing-amount");
    await input.fill("25.123456");
    expect(
      await input.evaluate(
        (amount) => amount.scrollWidth <= amount.clientWidth,
      ),
    ).toBe(true);
    await page.locator('.account-view [value="owner"]').check();
    const positions = await page.locator(".account-card").evaluateAll((cards) =>
      cards.map((card) =>
        [...card.querySelectorAll(".account-amount")].map((amount) => {
          const box = amount.getBoundingClientRect();
          if (box.right > card.getBoundingClientRect().right)
            throw Error("Clipped amount");
          return Math.round(box.top);
        }),
      ),
    );
    expect(positions[0]).toEqual(positions[1]);
    await page.setViewportSize({ width: 844, height: 390 });
    const copy = (await page.locator(".hero-copy").boundingBox())!;
    const cue = (await page.locator(".scroll-cue").boundingBox())!;
    expect(cue.y).toBeGreaterThan(copy.y + copy.height);
    await page.setViewportSize({ width: 320, height: 740 });
  }
});

test("the closing headline keeps two fixed, centered lines through every ending", async ({
  page,
}) => {
  await page.goto("/");
  const title = page.locator("#closing-title");
  await title.scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  const endings = title.locator(".closing-endings > span");
  const phrases = ["the default.", "permissionless.", "easy.", "for all."];
  await expect(endings).toHaveText(phrases);
  await expect(title).toHaveAccessibleName(
    "Financial freedom should be the default.",
  );
  await expect(endings.first()).toHaveCSS("animation-name", "closing-ending");
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const samples = await title.evaluate((heading) => {
      const line = heading.querySelector(".closing-endings")!;
      const animations = line.getAnimations({ subtree: true });
      const range = document.createRange();
      range.selectNodeContents(heading.firstChild!);
      return [0, 2000, 4000, 6000, 8000].map((ms) => {
        for (const animation of animations) {
          animation.pause();
          animation.currentTime = ms;
        }
        const current = [...line.children].find(
          (el) => getComputedStyle(el).opacity === "1",
        )!;
        const box = heading.getBoundingClientRect();
        return {
          phrase: current.textContent,
          first: range.getBoundingClientRect().toJSON(),
          centered: getComputedStyle(current).textAlign,
          lines: Math.round(
            box.height / parseFloat(getComputedStyle(heading).lineHeight),
          ),
        };
      });
    });
    expect(samples.map((s) => s.phrase)).toEqual([...phrases, phrases[0]]);
    for (const sample of samples) {
      expect(sample.first).toEqual(samples[0].first);
      expect(sample.centered).toBe("center");
      expect(sample.lines).toBe(2);
    }
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(endings.first()).toHaveCSS("animation-name", "none");
  await expect(endings.first()).toHaveCSS("opacity", "1");
  await expect(endings.nth(1)).toHaveCSS("opacity", "0");
});

test("card edge follows the pointer without disturbing input and respects reduced motion", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  const card = page.getByRole("region", { name: "Private account actions" });
  const amount = card.getByRole("textbox", { name: "Amount", exact: true });
  // Measure the interactive card once its labels have their final metrics.
  await expect(page.locator("[data-initial-action-card]")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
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
      "Shield",
      "Unshield",
      "Send",
      "Swap",
    ]);
    // The module is held, so wait for the static page's styles before measuring it.
    await page.waitForFunction(() =>
      [
        ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
      ].every((link) => link.sheet !== null),
    );
    // The document can keep waiting for the held module. After layout,
    // wait for the individual faces requested by the static page.
    await card.evaluate((element) => element.getBoundingClientRect().width);
    await page.waitForFunction(() =>
      [...document.fonts].every((face) => face.status !== "loading"),
    );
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
