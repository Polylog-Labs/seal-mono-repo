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
