import { expect, test } from "./fixtures/test";
import { checkDesktopOverview } from "./fixtures/overview-layout";

test("desktop tools, docs and the repository stay accessible as the sidebar collapses", async ({
  page,
}) => {
  await page.goto("/sandbox#overview");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const docs = nav.getByRole("link", { name: "Docs", exact: true });
  await expect(docs).toHaveAttribute("href", "https://docs.sealpool.app/");
  await checkDesktopOverview(page);

  const bell = page.getByRole("button", { name: "Notifications, 1 new" });
  await bell.click();
  await expect(
    page.getByText("Payments to claim", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bell).toBeFocused();
  await nav.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(docs).toBeInViewport();
  await expect(docs.locator("span")).toBeHidden();
  await docs.click({ trial: true });
  await page.reload();
  await nav.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(docs.locator("span")).toBeVisible();

  const footer = page.getByRole("navigation", { name: "SEAL resources" });
  const github = footer.getByRole("link", { name: "GitHub" });
  await expect(github).toHaveAttribute(
    "href",
    "https://github.com/Polylog-Labs/seal-mono-repo",
  );
  await expect(github).toHaveAttribute("rel", "noopener noreferrer");
  await expect(footer.getByRole("link", { name: /SEAL on X/ })).toBeVisible();
  await expect(footer.getByRole("link", { name: "Docs" })).toHaveCount(0);
});
