import { expect, test } from "@playwright/test";

test("app support links recovery, contact and legal pages on a small phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  for (const path of ["/privacy", "/tos"]) {
    await page.goto(path);
    await page.getByRole("link", { name: "App support" }).click();
    await expect(page).toHaveURL(/\/support$/);
  }
  await expect(
    page.getByRole("heading", { name: "SEAL app support" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "recovery guide" }),
  ).toHaveAttribute("href", "https://docs.sealpool.app/backup-recovery/");
  await expect(
    page.getByRole("link", { name: "@sealpoolapp" }),
  ).toHaveAttribute("href", "https://x.com/sealpoolapp");
  await expect(page.getByText("GitHub issues are public.")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open an issue on GitHub" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/Polylog-Labs/seal-mono-repo/issues/new",
  );
  await expect(
    page.getByRole("link", { name: "security@sealpool.app" }),
  ).toHaveAttribute("href", "mailto:security@sealpool.app");
  await expect(
    page.getByRole("link", { name: "disclosure policy" }),
  ).toHaveAttribute("href", "/security-policy.txt");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  await page.getByRole("link", { name: "Privacy policy" }).click();
  await expect(
    page.getByRole("heading", { name: "Privacy policy" }),
  ).toBeVisible();
});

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
  const links = x.or(github);
  await expect(links.first()).toHaveAccessibleName(/SEAL on X/);
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await github.click({ trial: true });
    // The page can still be settling after a resize. Compare the same frame.
    const [left, right] = await links.evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width } = element.getBoundingClientRect();
        return { x, y, width };
      }),
    );
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect(right.y).toBeCloseTo(left.y, 0);
    expect(right.x + right.width).toBeLessThanOrEqual(width);
  }
});
