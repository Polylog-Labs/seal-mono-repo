import { expect, test, type Page } from "./fixtures/test";
import { fundedAccount } from "./fixtures/phone-reviews";
import { navigateMobile } from "./mobile-navigation";
import mock from "../test-support/fork-deployment.ts";
import { installPool } from "./fixtures/seal-pool";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { fakeRelayer, installBackupRelayer } from "./fixtures/backup-relayer";
import { accountDock, DEVICE_PASSWORD } from "./fixtures/account-setup";

// These cases reveal a synthetic recovery phrase. Keep it out of screenshots and traces.
test.use({ trace: "off", screenshot: "off" });
test.beforeEach(({ page }) => mockAppleBridge(page));

async function openSettings(page: Page, platform: string) {
  if (platform === "macOS")
    await page
      .locator(".mac-sidebar")
      .getByRole("button", { name: "Settings" })
      .click();
  else await navigateMobile(page, "Settings");
}

test.describe("app wallet account lifecycle", { tag: "@app" }, () => {
  test("a cancelled export preserves the reminder and the relayer waits for consent", async ({
    page,
  }, info) => {
    const store = fakeRelayer();
    await installBackupRelayer(page, store);
    await page.goto("/");
    await page
      .getByRole("button", { name: "Get started", exact: true })
      .click();
    const dock = accountDock(page);
    await dock
      .getByLabel("Device password", { exact: true })
      .fill(DEVICE_PASSWORD);
    await dock
      .getByLabel("Confirm device password", { exact: true })
      .fill(DEVICE_PASSWORD);
    await dock
      .getByRole("button", { name: "Create account", exact: true })
      .click();
    const reveal = dock.getByRole("button", { name: "Show my recovery words" });
    await expect(reveal).toBeVisible();
    await reveal.click();
    await expect(
      dock.locator(".recovery-words:not(.concealed) li"),
    ).toHaveCount(24);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(reveal).toBeVisible();
    expect(
      await dock
        .locator(".recovery-word")
        .evaluateAll((words) =>
          words.every((word) => /^•+$/.test(word.textContent ?? "")),
        ),
    ).toBe(true);
    const save = dock.getByRole("button", { name: "Save recovery file (PDF)" });
    await save.click();
    await expect(dock.getByRole("alert")).toContainText("Saving cancelled.");
    await expect(
      dock.getByRole("button", { name: "Done", exact: true }),
    ).toHaveCount(0);
    await page.evaluate(() => {
      document.documentElement.dataset.exportResult = "completed";
    });
    await save.click();
    await expect(dock.getByText(/Export complete/)).toBeVisible();
    await dock.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dock).toBeHidden();
    await openSettings(page, info.project.name);
    const section = page.getByRole("region", { name: "Account and backup" });
    await expect(
      section.getByRole("button", { name: "Show or save again" }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-copies", /^[1-9]/);
    await section.getByRole("button", { name: "Turn on", exact: true }).click();
    await expect(dock).toContainText("wallet keys, contacts and history");
    expect(store.writes).toHaveLength(0);
    await dock
      .getByRole("button", { name: "Turn on automatic backup" })
      .click();
    await expect.poll(() => store.writes.length, { timeout: 30000 }).toBe(1);
    await dock.getByRole("button", { name: "Done", exact: true }).click();
    await section
      .getByRole("button", { name: "Turn off", exact: true })
      .click();
    await expect(
      section.getByRole("button", { name: "Turn on", exact: true }),
    ).toBeVisible();
    expect(store.writes).toHaveLength(1);
  });

  test("biometric cancellation, locked launch, unlock and failed removal are recoverable", async ({
    page,
  }, info) => {
    const method = info.project.name === "macOS" ? "Touch ID" : "Face ID";
    await page.addInitScript((name) => {
      document.addEventListener(
        "readystatechange",
        () => {
          document.documentElement.dataset.biometry = name;
        },
        { once: true },
      );
    }, method);
    await installPool(page, mock);
    await page
      .getByRole("button", { name: "Get started", exact: true })
      .click();
    const dock = accountDock(page);
    const start = dock.getByRole("button", { name: "Continue with " + method });
    await expect(start).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.cancelBiometry = "1";
    });
    await start.click();
    await expect(dock.getByRole("alert")).toContainText("Nothing was changed.");
    await expect(
      dock.getByRole("button", { name: "Use a password instead" }),
    ).toBeVisible();
    await page.evaluate(() => {
      delete document.documentElement.dataset.cancelBiometry;
    });
    await start.click();
    await dock.getByRole("button", { name: "Do this later" }).click();
    await expect(dock).toBeHidden();
    await page.reload();
    await expect(page.getByTestId("private-balance")).toHaveText(
      "Balance locked",
    );
    await expect(page.locator("html")).not.toHaveAttribute("data-prompts");
    await page.evaluate(() => {
      document.documentElement.dataset.cancelBiometry = "1";
    });
    await page
      .getByRole("button", { name: "Unlock account", exact: true })
      .click();
    await expect(dock.getByRole("alert")).toContainText(
      "Try Face ID or Touch ID again",
    );
    await expect(page.locator("html")).toHaveAttribute("data-prompts", "1");
    await page.evaluate(() => {
      delete document.documentElement.dataset.cancelBiometry;
    });
    await dock.getByRole("button", { name: "Unlock with " + method }).click();
    await expect(dock).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute("data-prompts", "2");
    await expect(page.getByTestId("private-balance")).toContainText("$0");

    // A freshly unlocked app still needs the user's confirmation and a
    // second biometric check before it can clear any on-device data.
    await openSettings(page, info.project.name);
    const clear = page.getByRole("button", {
      name: "Clear account data",
      exact: true,
    });
    await clear.click();
    const confirm = page.getByRole("group", { name: "Confirm clearing" });
    await expect(clear).toBeDisabled();
    await confirm.getByRole("checkbox").check();
    await page.evaluate(() => {
      document.documentElement.dataset.cancelBiometry = "1";
    });
    await clear.click();
    await expect(page.locator("html")).toHaveAttribute("data-prompts", "3");
    await expect(confirm.locator(".clear-account-error")).toBeVisible();
    const hasCredential = () =>
      page.evaluate(() => sessionStorage.getItem("test-credential") !== null);
    expect(await hasCredential()).toBe(true);

    // Failed file cleanup must leave the Keychain entry and account intact.
    await page.evaluate(() => {
      delete document.documentElement.dataset.cancelBiometry;
      document.documentElement.dataset.failRemoval = "1";
    });
    await clear.click();
    await expect(page.locator("html")).toHaveAttribute("data-prompts", "4");
    await expect(confirm.locator(".clear-account-error")).toBeVisible();
    expect(await hasCredential()).toBe(true);
    await page.evaluate(() => {
      delete document.documentElement.dataset.failRemoval;
    });
    await Promise.all([page.waitForEvent("load"), clear.click()]);
    await expect.poll(hasCredential).toBe(false);
    if (info.project.name === "macOS")
      await page
        .locator(".mac-sidebar")
        .getByRole("button", { name: "Overview" })
        .click();
    else await navigateMobile(page, "Overview");
    await expect(
      page.getByRole("button", { name: "Get started", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Unlock account", exact: true }),
    ).toHaveCount(0);
  });
});

test(
  "account transfer stops a late camera response and waits for an explicit retry",
  { tag: "@app" },
  async ({ page }, info) => {
    await page.addInitScript(() => {
      const state = () => document.documentElement.dataset;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: async () => {
            state().cameraRequests = String(
              Number(state().cameraRequests ?? "0") + 1,
            );
            // The request is still pending as SEAL is sent to the background.
            await new Promise<void>((resolve) =>
              window.addEventListener("release-test-camera", () => resolve(), {
                once: true,
              }),
            );
            return {
              getTracks: () => [
                {
                  stop: () => {
                    state().cameraStopped = "yes";
                  },
                },
              ],
            };
          },
        },
      });
    });
    await fundedAccount(page);
    await openSettings(page, info.project.name);
    await page
      .getByRole("region", { name: "Account and backup" })
      .getByRole("button", { name: "Share", exact: true })
      .click();
    const camera = page.locator(".frame-scanner");
    const root = page.locator("html");
    await expect(camera).toBeVisible();
    await expect(root).toHaveAttribute("data-camera-requests", /^[1-9]/);
    const count = Number(await root.getAttribute("data-camera-requests"));
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("release-test-camera"));
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(camera.getByRole("status")).toHaveText("Camera paused");
    await expect(root).toHaveAttribute("data-camera-stopped", "yes");
    await expect(root).toHaveAttribute("data-camera-requests", String(count));
    await camera.getByRole("button", { name: "Try camera again" }).click();
    await expect
      .poll(async () => Number(await root.getAttribute("data-camera-requests")))
      .toBeGreaterThan(count);
    await accountDock(page)
      .getByRole("button", { name: "Close dialog" })
      .click();
    await expect(camera).toHaveCount(0);
  },
);
