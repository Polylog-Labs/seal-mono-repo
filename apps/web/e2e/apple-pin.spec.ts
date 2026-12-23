import { expect, test } from "./fixtures/test";
import { createRootPhrase } from "../src/account-root";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { accountDock, accountSignup, shot } from "./fixtures/account-setup";
import { confirmPin, enterPin, optIntoFaceID } from "./fixtures/iphone-pin";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { fundedAccount } from "./fixtures/phone-reviews";
import { installPool } from "./fixtures/seal-pool";
import { navigateMobile } from "./mobile-navigation";
import mock from "../test-support/fork-deployment.ts";

// The exported recovery file stays in this page's memory. Never log its contents.
test.use({ trace: "off", screenshot: "off" });
test.beforeEach(async ({ page }) => mockAppleBridge(page));

test(
  "signup keeps the iPhone keypad on the wave through PIN confirmation",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    await accountSignup(page).click();
    const dock = accountDock(page);
    const keys = dock.locator(".pin-keys");
    const wave = page.locator(".signup-wave");
    await expect(wave).toBeVisible();
    await expect(page.locator(".mobile-nav")).toHaveCount(0);
    await expect(keys).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height, top, bottom] of [
      [320, 568, 20, 0],
      [393, 852, 54, 34],
      [440, 956, 62, 34],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        ([top, bottom]) => {
          const style = document.documentElement.style;
          style.setProperty("--safe-top", top + "px");
          style.setProperty("--safe-bottom", bottom + "px");
        },
        [top, bottom],
      );
      await expect(keys).toBeInViewport({ ratio: 1 });
      const initial = (await keys.boundingBox())!;
      expect(initial.y + initial.height).toBeLessThan(height - bottom);
      await enterPin(dock);
      await expect(
        dock.getByRole("heading", { name: "Confirm your PIN" }),
      ).toBeVisible();
      await expect(wave).toBeVisible();
      await expect(dock.locator(".pin-words-link")).toHaveCount(0);
      expect(await keys.boundingBox()).toEqual(initial);
      await dock.getByRole("button", { name: "Start over" }).click();
      await expect(
        dock.getByRole("heading", { name: "Create a six-digit PIN" }),
      ).toBeVisible();
      expect(await keys.boundingBox()).toEqual(initial);
    }
  },
);

test(
  "custom words have a private step and change only when applied",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    await accountSignup(page).click();
    const dock = accountDock(page);
    const link = dock.getByRole("button", {
      name: "Use my own recovery words",
    });
    const back = dock.getByRole("button", { name: "Back", exact: true });
    await expect(link).toBeVisible();
    const navigation = await back.boundingBox();
    await link.click();
    const words = dock.getByLabel("24 recovery words (BIP39), in order");
    const apply = dock.getByRole("button", { name: "Use these words" });
    await expect(dock.locator(".pin-keys")).toBeHidden();
    await expect(page.locator(".signup-wave")).toBeVisible();
    await expect(apply).toBeDisabled();
    await words.fill("one two three");
    await expect(dock.locator(".words-entry-bar")).toContainText("3 / 24");
    expect(await back.boundingBox()).toEqual(navigation);
    await back.click();
    await link.click();
    await expect(words).toHaveValue("");
    await words.fill("incorrect ".repeat(24));
    await expect(apply).toBeDisabled();
    await expect(dock.locator(".words-editor .form-error")).toBeVisible();
    expect(await back.boundingBox()).toEqual(navigation);
    await words.fill(createRootPhrase());
    await expect(apply).toBeEnabled();
    await dock.getByRole("button", { name: "Show", exact: true }).click();
    await expect(words).not.toHaveAttribute("data-concealed");
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pagehide")),
    );
    await expect(words).toHaveAttribute("data-concealed", "true");
    await apply.click();
    await expect(words).toHaveCount(0);
    const selected = dock.getByRole("button", {
      name: "Using my recovery words",
    });
    await selected.click();
    await words.clear();
    await back.click();
    await selected.click();
    await expect(apply).toBeEnabled();
    await dock
      .getByRole("button", { name: "Generate new words instead" })
      .click();
    await expect(link).toBeVisible();
    await expect(dock.locator(".pin-keys")).toBeVisible();
  },
);

test(
  "Back from recovery on a new phone returns to the signup choices",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    const dock = accountDock(page);
    await page
      .getByRole("button", { name: "Restore account", exact: true })
      .click();
    await dock.getByRole("button", { name: "Type the words instead" }).click();
    await expect(dock.locator("textarea")).toBeVisible();
    await dock.getByRole("button", { name: "Back", exact: true }).click();
    await expect(accountSignup(page)).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Try sandbox mode" }),
    ).toBeVisible();
  },
);

test(
  "a recovery PDF replaces a forgotten PIN for the same account",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    const dock = accountDock(page);
    await accountSignup(page).click();
    await enterPin(dock);
    await enterPin(dock, "12");
    await dock.getByRole("button", { name: "Start over" }).click();
    const filled = dock.locator(".pin-dots [data-filled]");
    await expect(filled).toHaveCount(0);
    await enterPin(dock);
    await enterPin(dock, "34");
    await page.evaluate(() => {
      window.dispatchEvent(
        new PageTransitionEvent("pagehide", { persisted: true }),
      );
    });
    await expect(filled).toHaveCount(0);
    await expect(
      dock.getByRole("heading", { name: "Create a six-digit PIN" }),
    ).toBeVisible();
    await enterPin(dock);
    await enterPin(dock, "123456");
    await expect(dock.getByRole("alert")).toContainText("didn’t match");
    await confirmPin(dock);
    const save = dock.getByRole("button", { name: "Save recovery file (PDF)" });
    await expect(save).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.exportResult = "completed";
      const original = URL.createObjectURL;
      URL.createObjectURL = (blob) => {
        const url = original(blob);
        if (!(blob instanceof Blob) || blob.type !== "application/pdf")
          return url;
        URL.createObjectURL = original;
        document.addEventListener(
          "select-recovery",
          (event) => {
            const picker = event.target as HTMLInputElement;
            const data = new DataTransfer();
            data.items.add(
              new File([blob], "recovery.pdf", { type: "application/pdf" }),
            );
            picker.files = data.files;
            picker.dispatchEvent(new Event("change", { bubbles: true }));
          },
          { once: true },
        );
        return url;
      };
    });
    await save.click();
    await dock.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dock).toBeHidden();
    const account = () =>
      page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) =>
          key.startsWith("fixture-pin-"),
        ),
      );
    const previous = await account();
    expect(previous).toHaveLength(1);
    await navigateMobile(page, "Settings");
    const identity = page.locator(".account-security .account-identity p");
    await expect(identity).toContainText("SEAL");
    const previousAddress = await identity.innerText();
    await page.getByRole("button", { name: "Lock", exact: true }).click();
    const restore = dock.getByRole("button", {
      name: "Restore account",
      exact: true,
    });
    await expect(restore).toBeVisible();
    await expect(
      page.locator(".account-security, .mobile-nav, .account-picker-one"),
    ).toHaveCount(0);
    await restore.click();
    await dock.getByRole("button", { name: "Back", exact: true }).click();
    await expect(
      dock.getByRole("heading", { name: "Enter your PIN" }),
    ).toBeVisible();
    await expect(page.locator(".balance-card, .account-signup")).toHaveCount(0);
    await restore.click();
    await dock
      .locator('input[type="file"]')
      .first()
      .dispatchEvent("select-recovery", { bubbles: true });
    await dock.getByRole("button", { name: "Continue", exact: true }).click();
    await confirmPin(dock, "854103");
    await dock.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dock).toBeHidden();
    await expect.poll(account).not.toEqual(previous);
    expect(await account()).toHaveLength(1);
    await page.reload();
    await expect(dock.locator(".account-picker-entry")).toHaveCount(0);
    await enterPin(dock);
    await expect(dock.getByRole("alert")).toHaveText(
      "Incorrect PIN. Try again.",
    );
    await enterPin(dock, "854103");
    await expect(dock).toBeHidden();
    await navigateMobile(page, "Settings");
    await expect(identity).toHaveText(previousAddress);
  },
);

test(
  "idle lock replaces a transfer page and keeps the PIN and restore action reachable",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    const dock = accountDock(page);
    await accountSignup(page).click();
    await confirmPin(dock);
    await dock.getByRole("button", { name: "Do this later" }).click();
    await navigateMobile(page, "Transfers");
    await expect(page.locator(".transfers-page")).toBeVisible();

    // Let the default inactivity period elapse while the app is suspended.
    await page.clock.setFixedTime(new Date(Date.now() + 21 * 60_000));
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    const restore = dock.getByRole("button", {
      name: "Restore account",
      exact: true,
    });
    await expect(restore).toBeVisible();
    await expect(
      page.locator(".transfers-page, .mobile-nav, .topbar, .balance-card"),
    ).toHaveCount(0);
    await expect(page.getByText("Private balance locked")).toHaveCount(0);
    const keys = dock.locator(".pin-keys");
    for (const [width, height, top, bottom] of [
      [320, 568, 20, 0],
      [393, 852, 54, 34],
      [440, 956, 62, 34],
      [844, 390, 0, 21],
      [667, 375, 0, 0],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        ([top, bottom]) => {
          const style = document.documentElement.style;
          style.setProperty("--safe-top", top + "px");
          style.setProperty("--safe-bottom", bottom + "px");
        },
        [top, bottom],
      );
      await expect(keys).toBeInViewport({ ratio: 1 });
      await expect(restore).toBeInViewport({ ratio: 1 });
      const pad = (await keys.boundingBox())!;
      const button = (await restore.boundingBox())!;
      expect(button.y).toBeGreaterThan(pad.y + pad.height);
      expect(button.y + button.height).toBeLessThanOrEqual(height - bottom);
      expect(
        (await dock
          .getByRole("button", { name: "0", exact: true })
          .boundingBox())!.height,
      ).toBeGreaterThanOrEqual(44);
      await shot(page, "iPhone-Idle");
    }
    // Return to the fixture chain's clock before checking block freshness.
    await page.clock.setFixedTime(new Date());
    // The Keychain can open before the transfer wallet finishes loading.
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        if (document.querySelector(".transfer-locked"))
          document.documentElement.dataset.lockedTransfer = "1";
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    await enterPin(dock);
    await expect(page.locator(".transfers-page")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Review transfer" }),
    ).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-locked-transfer",
    );
  },
);

test(
  "the lock screen keeps distinct PINs for multiple accounts",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    const dock = accountDock(page);
    const header = page.locator(".balance-card .account-switcher-trigger");
    await accountSignup(page).click();
    await confirmPin(dock);
    await dock.getByRole("button", { name: "Do this later" }).click();
    await expect(header).toHaveText("Account 1");
    await header.click();
    await page.getByRole("button", { name: "Create a new account" }).click();
    await confirmPin(dock, "582974");
    await dock.getByRole("button", { name: "Do this later" }).click();
    await expect(header).toHaveText("Account 2");
    await page.reload();
    await expect(dock.getByRole("radio", { name: /Account 2/ })).toBeChecked();
    await expect(dock.getByRole("button", { name: /Create/ })).toHaveCount(0);
    await enterPin(dock, "58");
    await dock.getByRole("radio", { name: /Account 1/ }).check();
    await expect(dock.locator(".pin-dots [data-filled]")).toHaveCount(0);
    await enterPin(dock, "582974");
    await expect(dock.getByRole("alert")).toHaveText(
      "Incorrect PIN. Try again.",
    );
    await enterPin(dock);
    await expect(header).toHaveText("Account 1");
  },
);

test(
  "an encrypted app copy without local credentials offers only recovery",
  { tag: "@ios" },
  async ({ page }) => {
    await page.addInitScript(() =>
      sessionStorage.setItem("fixture-copy-only", "1"),
    );
    await installPool(page, mock);
    const restore = page.getByRole("button", {
      name: "Restore account",
      exact: true,
    });
    await expect(restore).toBeVisible();
    await expect(
      page.locator(".account-signup, .pin-pad, .balance-card, .mobile-nav"),
    ).toHaveCount(0);
    await restore.click();
    await accountDock(page)
      .getByRole("button", { name: "Back", exact: true })
      .click();
    await expect(restore).toBeVisible();
    await expect(page.getByTestId("private-balance")).toHaveCount(0);
  },
);

test(
  "adding and changing an iPhone PIN preserves the existing vault",
  { tag: "@ios" },
  async ({ page }) => {
    await fundedAccount(page);
    const dock = accountDock(page);
    await navigateMobile(page, "Settings");
    await page.getByRole("button", { name: "Set up PIN" }).click();
    await dock
      .getByLabel("Current device password", { exact: true })
      .fill(FIXTURE_PASSWORD);
    await confirmPin(dock);
    await expect(dock).toBeHidden();
    await page.getByRole("button", { name: "Change PIN" }).click();
    await enterPin(dock);
    await confirmPin(dock, "462931");
    await expect(dock).toBeHidden();
    await page.reload();
    await enterPin(dock);
    await expect(dock.getByRole("alert")).toHaveText(
      "Incorrect PIN. Try again.",
    );
    await enterPin(dock, "462931");
    await expect(dock).toBeHidden();
    await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  },
);

test(
  "a Face ID account created before PINs keeps its original unlock until setup succeeds",
  { tag: "@ios" },
  async ({ page }) => {
    await page.addInitScript(() =>
      document.addEventListener(
        "readystatechange",
        () => {
          document.documentElement.dataset.biometry = "Face ID";
        },
        { once: true },
      ),
    );
    await installPool(page, mock);
    const dock = accountDock(page);
    await accountSignup(page).click();
    await optIntoFaceID(dock);
    await confirmPin(dock);
    await dock.getByRole("button", { name: "Do this later" }).click();
    await expect(dock).toBeHidden();
    // Model the app's previous release with exactly its v3 local access record.
    // The account data and synthetic biometric credential are unchanged.
    await page.evaluate(async () => {
      const { savedAccessIds, readAccessRecord } = await import(
        "/src/private-account.ts"
      );
      const { writeAccountStorage } = await import("/src/account-storage.ts");
      const [id] = savedAccessIds();
      const record = await readAccessRecord(id);
      if (!record?.pin || !record.passkey)
        throw new Error("Missing test credential");
      sessionStorage.removeItem("fixture-pin-" + record.pin.credentialId);
      const legacy = { ...record, version: 3, pin: undefined };
      await writeAccountStorage(
        "seal:account-access:" + id,
        JSON.stringify(legacy),
      );
    });
    await page.reload();
    await expect(page.getByTestId("private-balance")).toContainText("$0");
    await navigateMobile(page, "Settings");
    await page.getByRole("button", { name: "Set up PIN" }).click();
    const html = page.locator("html");
    await html.evaluate((node) => {
      node.setAttribute("data-cancel-biometry", "1");
    });
    await confirmPin(dock);
    await expect(dock.getByRole("alert")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("private-balance")).toContainText("$0");
    await navigateMobile(page, "Settings");
    await page.getByRole("button", { name: "Set up PIN" }).click();
    await confirmPin(dock);
    await expect(dock).toBeHidden();
    await page.addInitScript(() =>
      document.addEventListener(
        "readystatechange",
        () => {
          document.documentElement.dataset.cancelBiometry = "1";
        },
        { once: true },
      ),
    );
    await page.reload();
    await expect(html).toHaveAttribute("data-prompts", "1");
    await enterPin(dock);
    await expect(dock).toBeHidden();
    await expect(page.getByTestId("private-balance")).toContainText("$0");
  },
);
