import { unlockAccount } from "./fixtures/account-setup";
import { accountCatalog, emptySealPool, rpcUrl } from "./fixtures/seal-pool";
import { expect, test, type Page } from "./fixtures/test";
import deployed from "../test-support/fork-deployment.ts";

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

/**
 * Settings on a phone, in English and in Russian (longer words): every description reads at the
 * card's width with its buttons below, and nothing runs off the screen. A tester saw "No account
 * on this device" one word per line: the buttons beside it took the row and never wrapped.
 */
async function serveDeployment(page: Page) {
  await page.route(accountCatalog, (route) =>
    route.fulfill({
      json: {
        ...deployed,
        rpcUrl,
        rpcFallbacks: undefined,
        rpcPolicy: undefined,
      },
    }),
  );
  await emptySealPool(page, deployed);
}

/** Saves the fixture account in this browser; it stays locked. */
async function saveAccount(page: Page) {
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(async (config) => {
    const path = "/e2e/fixtures/account-access.ts";
    const { accountAccessFixture } = await import(/* @vite-ignore */ path);
    const account = await accountAccessFixture(config);
    await account.enroll();
    account.close();
  }, deployed);
}

/** Wrapped text narrower than this share of the page, and fields narrower than this, fail. */
const MIN_TEXT_SHARE = 0.6;
const MIN_FIELD_WIDTH = 120;

/** What reads badly at this width: squeezed text or fields, and anything off the screen. */
function layoutProblems(page: Page) {
  return page.evaluate(
    ({ share, field }) => {
      const problems: string[] = [];
      const settings = document.querySelector(".settings-page")!;
      const width = settings.getBoundingClientRect().width;
      const describe = (element: Element) =>
        `${element.tagName.toLowerCase()} "${(element.textContent ?? "").trim().slice(0, 40)}"`;
      for (const text of settings.querySelectorAll(
        ".setting-row p, .protocol-fees-summary dt",
      )) {
        // Text that fits on one line may be short; text that wraps needs room.
        const box = text.getBoundingClientRect();
        const line = parseFloat(getComputedStyle(text).lineHeight);
        if (box.height > line * 1.5 && box.width < width * share)
          problems.push(`${Math.round(box.width)}px wide: ${describe(text)}`);
      }
      for (const input of settings.querySelectorAll(".rpc-url-row input")) {
        const box = input.getBoundingClientRect();
        if (box.width > 0 && box.width < field)
          problems.push(`field ${Math.round(box.width)}px: #${input.id}`);
      }
      for (const element of settings.querySelectorAll("p, strong, button")) {
        const box = element.getBoundingClientRect();
        if (box.width > 0 && (box.left < 0 || box.right > innerWidth + 0.5))
          problems.push(`off screen: ${describe(element)}`);
      }
      if (document.documentElement.scrollWidth > innerWidth)
        problems.push(`page ${document.documentElement.scrollWidth}px wide`);
      return problems;
    },
    { share: MIN_TEXT_SHARE, field: MIN_FIELD_WIDTH },
  );
}

const STATES = {
  none: "No account on this device",
  locked: "Account locked",
  open: "Recovery file",
} as const;

for (const language of ["en", "ru"] as const) {
  for (const state of Object.keys(STATES) as (keyof typeof STATES)[]) {
    test(`settings read at phone widths: ${state} account, ${language}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await serveDeployment(page);
      if (state !== "none") await saveAccount(page);
      await page.goto("/");
      await expect(page.locator(".app-shell")).toBeVisible();
      // Unlocked in English; a reload keeps the account open.
      if (state === "open") await unlockAccount(page, FIXTURE_PASSWORD);
      await page.evaluate(
        (locale) => localStorage.setItem("seal:language", locale),
        language,
      );
      await page.goto("/?page=settings");
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      if (state === "locked") {
        await expect(
          page.locator(".topnav-deposit .account-avatar-lock"),
        ).toBeVisible();
      }
      const account = page.locator(".account-security");
      const title = account
        .locator(".setting-row:not(.account-identity) strong")
        .first();
      if (language === "en") await expect(title).toHaveText(STATES[state]);
      else await expect(title).not.toHaveText(STATES[state]);
      // Every section open, the advanced settings included.
      const closed = page.locator(
        ".settings-page details:not([open]) > summary",
      );
      while ((await closed.count()) > 0) await closed.first().click();
      const message = account
        .locator(".setting-row:not(.account-identity) p")
        .first();
      for (const width of [390, 360, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await expect.poll(() => layoutProblems(page)).toEqual([]);
        // The first description takes a few lines, not one per word.
        const lines = await message.evaluate(
          (element) =>
            element.getBoundingClientRect().height /
            parseFloat(getComputedStyle(element).lineHeight),
        );
        expect(lines).toBeLessThanOrEqual(4);
      }
    });
  }
}
