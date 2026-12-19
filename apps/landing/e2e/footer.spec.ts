import { expect, test } from "@playwright/test";

test("X and GitHub stay side by side at phone and desktop widths", async ({
  page,
}) => {
  await page.goto("/");
  const footer = page.getByRole("contentinfo");
  const x = footer.getByRole("link", { name: /SEAL on X/ });
  const github = footer.getByRole("link", { name: "GitHub" });
  await expect(github).toHaveAttribute(
    "href",
    "https://github.com/Polylog-Labs/seal-mono-repo",
  );
  await expect(github).toHaveAttribute("rel", "noopener noreferrer");
  await expect(github).toHaveAttribute("target", "_blank");
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await github.click({ trial: true });
    const left = (await x.boundingBox())!;
    const right = (await github.boundingBox())!;
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect(right.y).toBeCloseTo(left.y, 0);
    expect(right.x + right.width).toBeLessThanOrEqual(width);
  }
});

test("support opens from the legal pages and links to GitHub issues", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  for (const path of ["/privacy", "/tos"]) {
    await page.goto(path);
    await page.getByRole("link", { name: "Support" }).click();
    await expect(page).toHaveURL(/\/support$/);
    await expect(
      page.getByRole("heading", { name: "Support", level: 1 }),
    ).toBeVisible();
  }
  await expect(
    page.getByRole("link", { name: "Open an issue on GitHub" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/Polylog-Labs/seal-mono-repo/issues/new",
  );
  await expect(
    page.getByRole("link", { name: "security@sealpool.app" }),
  ).toHaveAttribute("href", "mailto:security@sealpool.app");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
});
