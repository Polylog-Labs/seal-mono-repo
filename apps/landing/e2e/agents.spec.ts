import { expect, test, type Page } from "@playwright/test";

const publicGuide = "https://sealpool.app/agents.md";

function layout(page: Page) {
  return page
    .locator(
      "#agents, .agents-actions > *, .agents-skill, .agents-chat, #build",
    )
    .evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height];
      }),
    );
}

test.use({ reducedMotion: "reduce" });

test("the copy action shares only the public guide without shifting the page", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/?source=preview#agents");
  const section = page.locator("#agents:has(+ #build)");
  const copy = section.getByRole("button", {
    name: "Copy and give to your agent",
  });
  await expect(copy).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await copy.scrollIntoViewIfNeeded();
  const before = await layout(page);
  await copy.click();
  const check = copy.locator(".agents-check");
  await expect(check).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    publicGuide,
  );
  // Inspect the icon before each clipboard promise settles. A retrying
  // visibility assertion would miss a one-frame flash.
  for (let repeat = 0; repeat < 4; repeat++) {
    const visible = await check.evaluate((icon) => {
      icon.closest("button")!.click();
      return icon.checkVisibility();
    });
    expect(visible).toBe(true);
  }
  expect(await layout(page)).toEqual(before);
  await expect(check).toBeHidden();
  expect(await layout(page)).toEqual(before);
  await expect(section.locator(".agents-skill")).toHaveAttribute(
    "href",
    /\/agents\/#use-the-wallet-skill-again$/,
  );
});

test("a phone with clipboard access denied selects the same link in place", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: () =>
          Promise.reject(new DOMException("Denied", "NotAllowedError")),
      },
    });
  });
  await page.goto("/es#agents");
  const copy = page.locator("[data-copy-guide]");
  await expect(copy).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await copy.scrollIntoViewIfNeeded();
  const before = await layout(page);
  await copy.click();
  await expect(page.locator(".agents-link")).toBeFocused();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    publicGuide,
  );
  expect(await layout(page)).toEqual(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    375,
  );
});

test("the guide and outcome examples work without JavaScript", async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({ javaScriptEnabled: false, baseURL });
  try {
    await page.goto("/#agents");
    const section = page.locator("#agents");
    await expect(section.locator("button")).toBeHidden();
    await expect(section.getByText("SEAL is a private wallet")).toBeVisible();
    await expect(
      section.getByText("Contracts are deployed on Ethereum and Base"),
    ).toBeVisible();
    await expect(section.getByText("shield ETH and withdraw")).toBeVisible();
    await section.getByRole("radio", { name: "Earn" }).check();
    await expect(section.getByText("separate move into Aave")).toBeVisible();
    await section.getByRole("radio", { name: "Trade" }).check();
    await expect(section.getByText("sharing the pair and size")).toBeVisible();
    const link = section.getByRole("link", { name: publicGuide });
    await expect(link).toHaveAttribute("href", "/agents.md");
    const response = await page.request.get("/agents.md");
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toMatch(/^text\/markdown/);
    const guide = await response.text();
    expect(guide).toContain("The planner cannot make deposits.");
    expect(guide).toContain("seal --json outcome plan privacy");
    expect(guide).toContain("seal skill show");
  } finally {
    await page.close();
  }
});
