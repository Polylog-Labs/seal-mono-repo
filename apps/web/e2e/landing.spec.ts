import { expect, test } from "./fixtures/test";
const landing = process.env.SEAL_LANDING_TEST_URL || "http://127.0.0.1:4175";
const sections = [
  ".hero",
  "#why-seal",
  "#possibilities",
  "#trading",
  "#how-it-works",
  "#support",
  "#recovery",
  "#privacy",
  ".security-section",
  ".closing-section",
];
test("landing scrolls through the account, trading, privacy and recovery guides on mobile and desktop", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(landing);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    /Keep your onchain\s*financial life\s*private\./,
  );
  await expect(page.locator(".site-header [data-app-link]")).toHaveAttribute(
    "href",
    "https://app.sealpool.app/",
  );
  for (const section of ["#how-it-works", ".closing-section"]) {
    await expect(
      page.locator(section).getByRole("link", { name: /Try the sandbox/ }),
    ).toHaveAttribute(
      "href",
      "https://app.sealpool.app/sandbox?network=ethereum",
    );
  }
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    for (const section of sections) {
      await page.locator(section).scrollIntoViewIfNeeded();
      await expect(page.locator(section)).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${section} at ${width}px`,
      ).toBe(true);
    }
  }
  await expect(page.locator("#how-it-works")).toContainText(
    "deposits are public.",
  );
  await expect(page.locator("#how-it-works .simple-steps h3")).toHaveText([
    "Shield",
    "Use",
    "Unshield",
  ]);
  const recovery = page.locator("#recovery");
  await expect(recovery).toContainText("on paper or save a printable PDF");
  await expect(recovery).toContainText(/encrypted/i);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    /deployed on Ethereum and Base\. The hosted wallet uses Sepolia test tokens\./,
  );
  // Some sections span several screens. Reveal each lazy image as a visitor scrolls.
  for (const image of await page.locator('img[loading="lazy"]').all()) {
    await image.scrollIntoViewIfNeeded();
  }
  await expect
    .poll(() =>
      page
        .locator("img")
        .evaluateAll((images) =>
          images.every(
            (image) =>
              image instanceof HTMLImageElement &&
              image.complete &&
              image.naturalWidth > 0,
          ),
        ),
    )
    .toBe(true);
  expect(errors).toEqual([]);
  await page.setViewportSize({
    width: info.project.name === "iphone" ? 390 : 1440,
    height: 900,
  });
  // Reveal the complete story before capturing its responsive layout.
  for (const section of sections)
    await page.locator(section).scrollIntoViewIfNeeded();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.screenshot({
    path: info.outputPath("landing.png"),
    fullPage: true,
  });
});
test("the landing remains readable without JavaScript or animation", async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 360, height: 800 },
  });
  const page = await context.newPage();
  await page.goto(landing);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.locator("#how-it-works").scrollIntoViewIfNeeded();
  await expect(page.locator("#how-it-works h2")).toBeVisible();
  await expect(page.locator("#how-it-works .simple-steps > li")).toHaveCount(3);
  await page.locator("#recovery").scrollIntoViewIfNeeded();
  await expect(page.locator("#recovery .recovery-copy")).toBeVisible();
  await expect(page.locator("#recovery a")).toHaveAttribute(
    "href",
    "https://docs.sealpool.app/backup-recovery/",
  );
  await context.close();
});
test("old payment links move to the app without sending their fragments to a server", async ({
  page,
}) => {
  const destinations: string[] = [];
  await page.route("https://app.sealpool.app/**", (route) => {
    destinations.push(route.request().url());
    return route.fulfill({
      contentType: "text/html",
      body: "<h1>Application</h1>",
    });
  });
  await page.goto(landing + "/#demo-request=example-private-payload");
  await expect(page).toHaveURL(
    "https://app.sealpool.app/sandbox#demo-request=example-private-payload",
  );
  expect(destinations[0]).toBe("https://app.sealpool.app/sandbox");
});

test("landing theme follows the device, remembers a choice, and fits a narrow phone", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(landing);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  for (const selector of sections) {
    await page.locator(selector).scrollIntoViewIfNeeded();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  expect(await page.locator('link[rel="icon"]').getAttribute("href")).toContain(
    "seal-icon",
  );
});

test("landing theme switch still works when optional storage is blocked", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new Error("Blocked");
    };
    Storage.prototype.setItem = () => {
      throw new Error("Blocked");
    };
  });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(landing);
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(
    page.getByRole("link", { name: /Open app/ }).first(),
  ).toBeVisible();
});
