import type { Page } from "@playwright/test";

/** Narrow dialogs place fees and submission controls in a second panel. */
export async function openReviewPanel(page: Page) {
  const next = page.getByRole("dialog").getByRole("button", {
    name: "Continue to review",
    exact: true,
  });
  if (await next.isVisible()) await next.click();
}
