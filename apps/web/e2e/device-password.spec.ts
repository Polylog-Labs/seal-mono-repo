import { expect, test, type Page } from "./fixtures/test";
import deployed from "../test-support/sepolia-config.json" with { type: "json" };
import mock from "../test-support/fork-deployment.ts";
import {
  accountCatalog,
  emptySealPool,
  installPool,
  rpcUrl,
} from "./fixtures/seal-pool";
import {
  accountDock,
  lockAccount,
  openAccountDock,
  unlockAccount,
} from "./fixtures/account-setup";

/**
 * The device password is all that stands between a copy of the browser's data and the recovery
 * words (issue #336): an easy new one is warned about but allowed, and an easy one already in
 * use still opens its accounts and is offered a change.
 */

/** A device password from before the strength check: eight characters were enough. */
const OLD_PASSWORD = "device pw 1234";

/** The suite's synthetic Sepolia deployment, with an empty pool on an intercepted RPC. */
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
  // The pool as the app reads the deployment (seal-config.ts).
  await emptySealPool(page, mock);
}

test("a weak new device password is warned about but allowed, and a passphrase is one tap away", async ({
  page,
}) => {
  await installPool(page, mock);
  const dock = await openAccountDock(page);
  const start = dock.getByRole("button", { name: /Create a new account/ });
  if (await start.isVisible()) await start.click();
  const create = accountDock(page);
  const field = create.getByLabel("Device password", { exact: true });
  const confirm = create.getByLabel("Confirm device password", { exact: true });
  const submit = create.getByRole("button", {
    name: "Create account",
    exact: true,
  });
  await expect(
    create.getByText(
      "Anyone with a copy of this browser’s data can try passwords offline.",
    ),
  ).toBeVisible();
  // An easy password is the person's choice: SEAL warns, and doesn't block it.
  await field.fill("password");
  await expect(submit).toBeDisabled();
  await confirm.fill("password");
  await expect(
    create.getByText(
      "Common passwords and words are guessed first. Add more words.",
    ),
  ).toBeVisible();
  await expect(
    create.getByText("You can use this password, but it is easy to guess", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(submit).toBeEnabled();
  await field.fill("Summer2024!");
  await confirm.fill("Summer2024!");
  await expect(submit).toBeEnabled();
  // A suggested passphrase is shown so it can be written down, then typed once more.
  const suggest = create.getByRole("button", {
    name: "Suggest a passphrase",
    exact: true,
  });
  await suggest.click();
  const phrase = await field.inputValue();
  expect(phrase.split(" ")).toHaveLength(5);
  await expect(field).toHaveAttribute("type", "text");
  await expect(confirm).toHaveAttribute("type", "text");
  await expect(confirm).toHaveValue("");
  await expect(create.locator(".password-strength .field-note")).toHaveText(
    "Hard to guess. Good.",
  );
  await expect(
    create.getByText("Write it down or save it in your password manager", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(submit).toBeDisabled();
  await confirm.fill(phrase);
  await expect(submit).toBeEnabled();
  await expect(
    create.getByText("You can use this password, but it is easy to guess", {
      exact: false,
    }),
  ).toHaveCount(0);
  // Hidden again, another suggestion shows itself too.
  await create
    .getByRole("button", { name: "Hide device password", exact: true })
    .click();
  await expect(field).toHaveAttribute("type", "password");
  await suggest.click();
  await expect(field).toHaveAttribute("type", "text");
  await expect(field).not.toHaveValue(phrase);
  // A long passphrase of the person's own is accepted too.
  await field.fill("purple monkey dishwasher lamp");
  await confirm.fill("purple monkey dishwasher lamp");
  await expect(submit).toBeEnabled();
});

test("an older weak device password still unlocks, and SEAL offers to change it", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await serveDeployment(page);
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.evaluate(
    async ({ config, password }) => {
      const path = "/e2e/fixtures/account-access.ts";
      const { accountAccessFixture } = await import(/* @vite-ignore */ path);
      const account = await accountAccessFixture(config, password);
      await account.enroll();
      account.close();
    },
    { config: deployed, password: OLD_PASSWORD },
  );
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await unlockAccount(page, OLD_PASSWORD);

  // The bell says so; nothing blocks the account.
  await page.getByRole("button", { name: /^Notifications/ }).click();
  const menu = page.getByRole("dialog", { name: "Notifications" });
  await expect(
    menu.getByText("Your device password is easy to guess"),
  ).toBeVisible();
  await menu
    .getByRole("button", { name: "Change device password", exact: true })
    .click();

  const panel = accountDock(page);
  await panel
    .getByLabel("Current device password", { exact: true })
    .fill(OLD_PASSWORD);
  const field = panel.getByLabel("Device password", { exact: true });
  const confirm = panel.getByLabel("Confirm device password", { exact: true });
  const submit = panel.getByRole("button", {
    name: "Change device password",
    exact: true,
  });
  await field.fill("abcd1234efgh");
  await confirm.fill("abcd1234efgh");
  await expect(
    panel.getByText(
      "Sequences and repeats like abcd, 1234 or aaaa are guessed first. Add more words.",
    ),
  ).toBeVisible();
  // Allowed, with a warning; this test moves on to a strong one.
  await expect(submit).toBeEnabled();
  await panel
    .getByRole("button", { name: "Suggest a passphrase", exact: true })
    .click();
  const phrase = await field.inputValue();
  await confirm.fill(phrase);
  await submit.click();
  await expect(panel.getByText("Device password changed.")).toBeVisible({
    timeout: 30_000,
  });
  await panel.getByRole("button", { name: "Done", exact: true }).click();

  // The prompt is gone, and the new passphrase is the one that unlocks.
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(
    menu.getByText("Your device password is easy to guess"),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await lockAccount(page);
  await unlockAccount(page, phrase);
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(
    menu.getByText("Your device password is easy to guess"),
  ).toHaveCount(0);
});
