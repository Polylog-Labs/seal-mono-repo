import type { Page } from "@playwright/test";

/** Install the synthetic Tauri commands before the app's entry module runs. */
export async function mockAppleBridge(page: Page) {
  await page.route(
    /\/(?:src\/main|e2e\/fixtures\/transfer-presentation)\.tsx(?:\?.*)?$/,
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body:
          'import "/e2e/fixtures/apple-shell.ts";\n' + (await response.text()),
      });
    },
  );
}
