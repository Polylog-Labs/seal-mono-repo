import { expect, test, type Locator, type Page } from "./fixtures/test";
import {
  enterPin,
  confirmPin,
  optIntoFaceID,
  TEST_PIN,
} from "./fixtures/iphone-pin";
import { fundedAccount } from "./fixtures/phone-reviews";
import { navigateMobile } from "./mobile-navigation";
import mock from "../test-support/fork-deployment.ts";
import { accountCatalog, installPool, rpcUrl } from "./fixtures/seal-pool";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import { fakeRelayer, installBackupRelayer } from "./fixtures/backup-relayer";
import {
  accountDock,
  accountSignup,
  checkPaperBackup,
  DEVICE_PASSWORD,
  lockedAccount,
  shot,
  unlockAccount,
} from "./fixtures/account-setup";

// These cases reveal a synthetic recovery phrase. Keep it out of screenshots and traces.
test.use({ trace: "off", screenshot: "off" });
test.beforeEach(async ({ page }, info) => {
  if (info.project.name !== "Safari") await mockAppleBridge(page);
});

async function openSettings(page: Page, platform: string) {
  if (platform === "macOS")
    await page
      .locator(".mac-sidebar")
      .getByRole("button", { name: "Settings" })
      .click();
  else await navigateMobile(page, "Settings");
}

async function checkWordLayout(page: Page, count: number) {
  const words = page.locator(".recovery-word");
  await expect(words).toHaveCount(count);
  // Report just the result, never the contents of the list.
  expect(
    await words.evaluateAll((nodes) =>
      nodes.every((node) => {
        const cell = node.parentElement!;
        const box = cell.getBoundingClientRect();
        const text = node.getBoundingClientRect();
        return (
          text.width > 0 &&
          text.left >= box.left &&
          text.right <= box.right &&
          box.left >= 0 &&
          box.right <= window.innerWidth
        );
      }),
    ),
  ).toBe(true);
}

// Check the first frame a user can act on. Scrolling first misses
// controls covered by the fixed phone tabs.
async function expectReachable(button: Locator) {
  await expect(button).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      button.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.bottom - 2,
          ),
        );
      }),
    )
    .toBe(true);
}

async function background(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function startPasswordSetup(page: Page) {
  await accountSignup(page).click();
  const dock = accountDock(page);
  const password = dock.getByRole("button", { name: "Use a password instead" });
  if (await password.isVisible()) await password.click();
  return dock;
}

test(
  "Safari panning the password field into view keeps the tab bar out of the way",
  { tag: "@phone" },
  async ({ page }, info) => {
    test.skip(
      info.project.name === "iPhone",
      "The app uses a dedicated keypad.",
    );
    await page.setViewportSize({ width: 375, height: 488 });
    await installPool(page, mock);
    const dock = await startPasswordSetup(page);
    const tabs = page.locator(".mobile-tabs");
    await expect(tabs).toHaveCount(0);
    await dock.getByLabel("Device password", { exact: true }).focus();
    // iPhone SE with Larger Text. The visible area remains short while
    // WebKit scrolls all the way to the bottom of the layout viewport.
    const pan = (offsetTop: number) =>
      page.evaluate((offsetTop) => {
        const visual = window.visualViewport!;
        Object.defineProperties(visual, {
          height: { configurable: true, value: 257 },
          offsetTop: { configurable: true, value: offsetTop },
        });
        visual.dispatchEvent(new Event("scroll"));
      }, offsetTop);
    await pan(194);
    await expect(tabs).toBeHidden();
    await pan(231);
    await expect(tabs).toBeHidden();
    await dock.getByLabel("Device password", { exact: true }).blur();
    await expect(tabs).toHaveCount(0);
  },
);

test("Next focuses password confirmation and leaving the app hides both fields", async ({
  page,
}, info) => {
  test.skip(info.project.name === "iPhone", "The app uses a dedicated keypad.");
  if (info.project.name !== "macOS")
    await page.setViewportSize({ width: 375, height: 667 });
  await installPool(page, mock);
  const dock = await startPasswordSetup(page);
  const first = dock.getByLabel("Device password", { exact: true });
  const confirm = dock.getByLabel("Confirm device password", { exact: true });
  await first.fill(DEVICE_PASSWORD);
  await first.press("Enter");
  await expect(confirm).toBeFocused({ timeout: 2500 });
  await expect(first).toHaveAttribute("enterkeyhint", "next");
  await confirm.fill(DEVICE_PASSWORD);
  const submit = dock.getByRole("button", {
    name: "Create account",
    exact: true,
  });
  await expect(submit).toBeEnabled();
  await dock.getByRole("button", { name: "Show device password" }).click();
  await dock
    .getByRole("button", { name: "Show confirm device password" })
    .click();
  await expect(dock.locator('.secret-input input[type="text"]')).toHaveCount(2);
  await background(page);
  await expect(
    dock.locator('.secret-input input[type="password"]'),
  ).toHaveCount(2);
  await expect(submit).toBeEnabled();
  await dock.getByRole("button", { name: "Show device password" }).click();
  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
  });
  await expect(first).toHaveAttribute("type", "password");
});

async function createAccount(page: Page) {
  const dock = await startPasswordSetup(page);
  if (test.info().project.name === "iPhone") {
    await confirmPin(dock);
    return dock;
  }
  await dock
    .getByLabel("Device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await dock
    .getByLabel("Confirm device password", { exact: true })
    .fill(DEVICE_PASSWORD);
  await dock
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  return dock;
}

test("a paper backup alone completes setup and marks the account checked", async ({
  page,
}, info) => {
  await installPool(page, mock);
  const dock = await createAccount(page);
  await dock.getByRole("button", { name: "Show my recovery words" }).click();
  await checkWordLayout(page, 24);
  await checkPaperBackup(dock);
  await expect(page.locator(".recovery-notice")).toHaveCount(0);
  await openSettings(page, info.project.name);
  const section = page.getByRole("region", { name: "Account and backup" });
  await expect(section).toContainText("Checked");
  await expect(
    section.getByRole("button", { name: "Show or save again" }),
  ).toBeVisible();
});

test("recovery stays available when the first network sync fails", async ({
  page,
}, info) => {
  await installPool(page, mock);
  let requests = 0;
  let offline = true;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  await page.route(rpcUrl, async (route) => {
    if (!offline) return route.fallback();
    requests++;
    await pending;
    return route.abort("internetdisconnected");
  });
  const dock = await createAccount(page);
  await expect.poll(() => requests).toBeGreaterThan(0);
  const browser = info.project.name === "Safari";
  if (!browser)
    await expect(page.locator("html")).toHaveAttribute("data-copies", /^[1-9]/);
  const later = dock.getByRole("button", { name: "Do this later" });
  const save = dock.getByRole("button", { name: /^Save recovery file/ });
  await expect(later).toBeVisible();
  await expect(page.locator(".signup-wave")).toHaveCount(1);
  await expect(page.locator(".mac-sidebar, .mobile-tabs, .topnav")).toHaveCount(
    0,
  );
  await expect(dock.locator(".recovery-word")).toHaveCount(0);
  if (info.project.name === "iPhone") {
    const back = dock.getByRole("button", { name: "Back", exact: true });
    const title = dock.getByRole("heading", { name: "Your account is ready" });
    await expectReachable(back);
    const bar = (await back.boundingBox())!;
    const label = (await title.boundingBox())!;
    const step = (await dock.locator(".recovery-step").boundingBox())!;
    expect(bar.width).toBeGreaterThanOrEqual(44);
    expect(bar.height).toBeGreaterThanOrEqual(44);
    expect(
      Math.abs(bar.y + bar.height / 2 - label.y - label.height / 2),
    ).toBeLessThan(1);
    expect(
      Math.abs(label.x + label.width / 2 - page.viewportSize()!.width / 2),
    ).toBeLessThan(1);
    expect(step.y - bar.y - bar.height).toBeGreaterThanOrEqual(16);
  }
  await shot(page, info.project.name + "-Recovery");
  await expectReachable(save);
  await expectReachable(later);

  await later.click({ timeout: 5000 });
  await expect(dock).toBeHidden();
  const reminder = page.locator(".recovery-notice");
  try {
    await expect(page.getByTestId("balance-sync")).toBeVisible();
    // A new account holds nothing: it opens at zero before any answer from the network.
    await expect(page.getByTestId("private-balance")).toContainText("$0");
    await expect(page.locator(".assets-panel")).toContainText(
      "Shield or receive an asset to get started.",
    );
    await expect(reminder).toHaveCount(1);
    await expect(reminder).toHaveAttribute("role", "status");
  } finally {
    release();
  }
  const note = page.locator(".balance-card .balance-valuation-note");
  await expect(note).toHaveText(
    /^(You’re offline\. SEAL will update|Ethereum RPCs are currently unavailable\. SEAL will keep)/,
    { timeout: 30000 },
  );
  await expect(page.getByTestId("private-balance")).toContainText("$0");
  await shot(page, info.project.name + "-New-Offline");
  await expect(page.locator(".signup-wave")).toHaveCount(0);
  await expect(reminder).toHaveCount(1);
  await expect(reminder).toHaveAttribute("role", "status");
  await expect(
    page.getByRole("dialog", { name: "Request status" }),
  ).toHaveCount(0);
  const refresh = page.getByRole("button", { name: "Refresh balances" });
  await expect(refresh).toBeEnabled();
  offline = false;
  // On phones this is also the keyboard equivalent of pull-to-refresh.
  await refresh.press("Enter");
  await expect(note).toHaveCount(0);
  await expect(page.getByTestId("private-balance")).toContainText("$0");
  await expect(reminder).toHaveCount(1);
  await expect(reminder).toHaveAttribute("role", "status");
});

test("the pool's history is read while the account is being set up", async ({
  page,
}) => {
  let reads = 0;
  await installPool(page, mock, undefined, (q) => {
    if (q.method === "eth_getLogs") reads++;
    return undefined;
  });
  await startPasswordSetup(page);
  await expect.poll(() => reads).toBeGreaterThan(0);
});

test(
  "an offline phone suggests checking the connection without blaming it for an RPC outage",
  { tag: "@ios" },
  async ({ page }) => {
    await installPool(page, mock);
    await page.route(rpcUrl, (route) =>
      route.fulfill({ status: 503, body: "Unavailable" }),
    );
    const dock = await createAccount(page);
    await dock.getByRole("button", { name: "Do this later" }).click();
    const balance = page.getByTestId("private-balance");
    await expect(balance).toContainText("$0");
    // Without saved figures, as on an account restored from its words, nothing is known yet.
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage))
        if (key.startsWith("seal:account-rates:")) localStorage.removeItem(key);
    });
    await page.reload();
    await enterPin(lockedAccount(page));
    await expect(balance).toHaveText("RPCs are currently unavailable", {
      timeout: 30000,
    });
    await expect(
      page.getByText(/RPC (connection )?(failed|timed out)/i),
    ).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(balance).toHaveText("No internet connection");
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(balance).toBeInViewport({ ratio: 1 });
    expect(
      await balance.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(balance).toHaveText("RPCs are currently unavailable");
  },
);

// Check every frame. A screenshot after launch misses a flash of the locked
// dashboard or a jump when Face ID becomes available.
for (const method of ["Face ID", "PIN"]) {
  test(
    `the lock screen and overview actions stay put during ${method} unlock`,
    { tag: "@ios" },
    async ({ page }) => {
      const biometric = method === "Face ID";
      await page.addInitScript(() => {
        document.addEventListener(
          "readystatechange",
          () => {
            document.documentElement.dataset.biometry = "Face ID";
          },
          { once: true },
        );
      });
      await installPool(page, mock);
      const dock = accountDock(page);
      await accountSignup(page).click();
      if (biometric) await optIntoFaceID(dock);
      else
        await expect(
          dock.getByRole("switch", { name: "Unlock with Face ID" }),
        ).toHaveAttribute("aria-checked", "false");
      await confirmPin(dock);
      await dock.getByRole("button", { name: "Do this later" }).click();
      await expect(dock).toBeHidden();
      // An overlap with the tab bar would scroll the page when unlock opens.
      if (!biometric) await page.setViewportSize({ width: 320, height: 568 });
      await page.addInitScript(() => {
        const frames = new Map<string, Set<string>>();
        const measure = (name: string, selector: string) => {
          const element = document.querySelector(selector);
          if (!element?.checkVisibility({ checkVisibilityCSS: true })) return;
          const { x, y, width, height } = element.getBoundingClientRect();
          const values = frames.get(name) ?? new Set();
          values.add([x, y, width, height].join(","));
          frames.set(name, values);
          document.documentElement.dataset[name] = String(values.size);
        };
        function frame() {
          if (document.querySelector(".locked-account-card"))
            document.documentElement.dataset.lockedCard = "visible";
          measure("unlockPanel", ".account-lock");
          measure("unlockTitle", ".account-lock h3");
          measure("unlockOptions", ".mobile-unlock .pin-keys");
          measure(
            "openActions",
            ".overview-top:has(.live-balance) .quick-actions",
          );
          requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
      // Cancelling Face ID goes directly to PIN, even across a focus change.
      if (biometric)
        await page.addInitScript(() => {
          document.addEventListener(
            "readystatechange",
            () => {
              document.documentElement.dataset.cancelBiometry = "1";
            },
            { once: true },
          );
        });
      await page.reload();
      const html = page.locator("html");
      await expect(html).toHaveAttribute("data-unlock-options", "1");
      const restore = dock.getByRole("button", {
        name: "Restore account",
        exact: true,
      });
      await expectReachable(restore);
      await expect(page.locator(".signup-wave")).toBeVisible();
      await expect(
        page.locator(".account-picker-one, .topbar, .mobile-nav, .app-body"),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: /^(Back|Create|Unlock account)/ }),
      ).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByTestId("private-balance")).toHaveCount(0);
      await expect(restore).toBeVisible();
      if (biometric) {
        await expect(html).toHaveAttribute("data-prompts", "1");
        await expect(
          dock.getByRole("button", { name: "Unlock with Face ID" }),
        ).toBeEnabled();
      } else {
        await expect(html).not.toHaveAttribute("data-prompts");
        await expect(
          dock.getByRole("button", { name: "Unlock with Face ID" }),
        ).toHaveCount(0);
      }
      await shot(page, "iPhone-Lock-" + method);
      await enterPin(dock);
      await expect(dock).toBeHidden();
      await expect(page.getByTestId("private-balance")).toContainText("$0");
      await expect(html).toHaveAttribute("data-open-actions", "1");
      await expect(html).not.toHaveAttribute("data-locked-card");
      for (const key of ["unlock-panel", "unlock-title", "unlock-options"])
        expect(await html.getAttribute("data-" + key), key).toBe("1");
    },
  );
}

test.describe("app wallet account lifecycle", { tag: "@app" }, () => {
  test("a cancelled export preserves the reminder and the relayer waits for consent", async ({
    page,
  }, info) => {
    const store = fakeRelayer();
    await installBackupRelayer(page, store);
    await page.goto("/");
    const dock = await createAccount(page);
    const reveal = dock.getByRole("button", { name: "Show my recovery words" });
    const save = dock.getByRole("button", { name: "Save recovery file (PDF)" });
    await expectReachable(reveal);
    const words = dock.locator(".recovery-word");
    await expect(words).toHaveCount(0);
    await reveal.click();
    await checkWordLayout(page, 24);
    await background(page);
    await expect(reveal).toBeVisible();
    await expect(words).toHaveCount(0);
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

  async function createAppWallet(page: Page) {
    await installPool(page, mock);
    const dock = await createAccount(page);
    await dock.getByRole("button", { name: "Do this later" }).click();
    const copies = page.locator("html");
    await expect(copies).toHaveAttribute("data-copies", "1");
    await page
      .getByRole("button", { name: "Shield assets", exact: true })
      .click();
    const deposit = page.locator(".shield-page .shield-card");
    await expect(
      deposit.getByRole("tab", { name: "Shield", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await deposit.getByRole("button", { name: "Connect wallet" }).click();
    const make = page.getByRole("button", {
      name: /^Create a transparent EOA/,
    });
    await make.click();
    await expect(make).toBeHidden();
    await expect(copies).toHaveAttribute("data-copies", "2");
    if (await page.locator(".mac-sidebar").isVisible()) {
      await page
        .locator(".mac-sidebar")
        .getByRole("button", { name: "Overview" })
        .click();
    } else {
      await navigateMobile(page, "Overview");
    }
  }

  test("disconnect keeps the same Ethereum wallet available from the header and Settings", async ({
    page,
  }, info) => {
    const phone = info.project.name === "iPhone";
    if (phone) await page.setViewportSize({ width: 320, height: 667 });
    const header = page.locator(".topbar-actions");
    const active = header.locator(".wallet-pill:not(.wallet-pill-connect)");
    const connect = header.getByRole("button", {
      name: "Connect wallet",
      exact: true,
    });
    const menu = header.getByRole("region", { name: "Connected wallet" });
    const disconnect = menu.getByRole("button", { name: "Disconnect wallet" });
    await createAppWallet(page);
    await active.click();
    await expect(disconnect).toHaveAccessibleDescription(
      "You can reconnect in Settings → Transparent EOA addresses.",
    );
    await shot(page, info.project.name + "-WalletMenu");
    const address = await menu.locator(".wallet-address").innerText();
    expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const original = await active.boundingBox();
    await disconnect.click();
    await expect(connect).toBeVisible();
    if (phone) {
      await expectReachable(connect);
      expect(await connect.boundingBox()).toEqual(original);
    }
    await shot(page, info.project.name + "-Disconnected");
    await connect.click();
    const picker = page.getByRole("dialog", {
      name: "Connect wallet",
      exact: true,
    });
    await expect(picker.locator(".app-wallet-list li")).toHaveCount(1);
    const again = picker.getByRole("button", { name: "Connect", exact: true });
    await expectReachable(again);
    await shot(page, info.project.name + "-Reconnect");
    await again.click();
    await active.click();
    await expect(menu.locator(".wallet-address")).toHaveText(address);
    await disconnect.click();
    await expect(connect).toBeVisible();
    await page.reload();
    // A disconnect survives a relaunch. The saved wallet is still encrypted
    // with this account and can only be chosen after unlocking it again.
    if (phone) await expect(connect).toBeHidden();
    if (info.project.name === "iPhone") await enterPin(accountDock(page));
    else await unlockAccount(page);
    await expect(connect).toBeVisible();
    await expect(active).toHaveCount(0);
    await openSettings(page, info.project.name);
    const wallets = page.getByRole("region", {
      name: /Transparent EOA addresses/,
    });
    await expect(wallets.locator(".ethereum-wallet-text code")).toHaveText(
      address,
    );
    const choose = wallets.getByRole("button", {
      name: "Connect",
      exact: true,
    });
    await choose.scrollIntoViewIfNeeded();
    await expect(choose).toBeEnabled();
    if (phone) {
      expect((await choose.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(
        await wallets.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
    }
    await shot(page, info.project.name + "-WalletSettings");
    await choose.click();
    await expect(wallets.getByText("Connected", { exact: true })).toBeVisible();
    await expect(wallets.locator(".wallet-export")).toHaveCount(0);
    await active.click();
    await expect(menu.locator(".wallet-address")).toHaveText(address);
  });

  test("transparent EOA addresses keep their HD indices and require removal before a fourth", async ({
    page,
  }, info) => {
    await createAppWallet(page);
    await openSettings(page, info.project.name);
    const section = page.getByRole("region", {
      name: /Transparent EOA addresses/,
    });
    const manage = section.getByRole("button", { name: "Manage" });
    const picker = page.getByRole("dialog", {
      name: "Connect wallet",
      exact: true,
    });
    const make = picker.getByRole("button", {
      name: /^Create a transparent EOA/,
    });
    const indices = section.locator(".ethereum-wallet-kind");
    await expect(indices).toHaveText(["HD/0"]);
    for (let count = 2; count <= 3; count++) {
      await manage.click();
      await make.click();
      await expect(picker).toBeHidden();
      await expect(indices).toHaveCount(count);
      await expect(
        section
          .locator(".ethereum-wallet-row")
          .last()
          .getByText("Connected", { exact: true }),
      ).toBeVisible();
    }
    await expect(indices).toHaveText(["HD/0", "HD/1", "HD/2"]);
    await expect(section.locator(".ethereum-wallets-count")).toHaveText(
      "3 / 3",
    );
    await section.scrollIntoViewIfNeeded();
    await shot(page, info.project.name + "-EOAs");
    await manage.click();
    await expect(
      picker.getByText("Remove an address before adding another."),
    ).toBeVisible();
    await expect(picker.locator(".wallet-option")).toHaveCount(0);
    const remove = picker.getByRole("button", {
      name: "Remove Transparent EOA · HD/1",
    });
    await remove.click();
    await picker.getByRole("button", { name: "Keep", exact: true }).click();
    await expect(make).toBeHidden();
    await remove.click();
    await picker.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(make).toBeEnabled();
    await make.click();
    await expect(picker).toBeHidden();
    await expect(indices).toHaveText(["HD/0", "HD/2", "HD/3"]);
    await page.reload();
    if (info.project.name === "iPhone") await enterPin(accountDock(page));
    else await unlockAccount(page);
    await openSettings(page, info.project.name);
    await expect(indices).toHaveText(["HD/0", "HD/2", "HD/3"]);
  });

  test("wallet export reveals only the requested secret and conceals it on background", async ({
    page,
  }, info) => {
    await createAppWallet(page);
    await openSettings(page, info.project.name);
    const wallets = page.getByRole("region", {
      name: /Transparent EOA addresses/,
    });
    await wallets.getByRole("button", { name: "Export", exact: true }).click();
    const show = wallets.getByRole("button", { name: "Show seed phrase" });
    const key = wallets.locator(".wallet-export-key code");
    const words = wallets.locator(".recovery-word");
    await expect(show).toBeVisible();
    await expect(words).toHaveCount(0);
    await expect(key).toHaveCount(0);
    await show.click();
    await checkWordLayout(page, 12);
    await expect(key).toHaveCount(0);
    await wallets
      .getByRole("button", { name: "Show the private key instead" })
      .click();
    await expect(words).toHaveCount(0);
    await expect(key).toHaveCount(1);
    await wallets.getByRole("button", { name: "Hide private key" }).click();
    await expect(key).toHaveCount(0);
    await show.click();
    await checkWordLayout(page, 12);
    await background(page);
    await expect(show).toBeVisible();
    await expect(words).toHaveCount(0);
    await expect(key).toHaveCount(0);
  });

  test("late relayer discovery never replaces the unlock screen", async ({
    page,
  }) => {
    await installPool(page, mock);
    const dock = await createAccount(page);
    await dock.getByRole("button", { name: "Do this later" }).click();
    await expect(dock).toBeHidden();

    // The installed app reads its bundled catalog first. Hold discovery until
    // the saved account has painted, then answer with the service's key.
    await page.route(accountCatalog, (route) =>
      route.fulfill({
        json: {
          ...mock,
          rpcUrl,
          rpcFallbacks: [],
          relayerSubmissionKey: undefined,
        },
      }),
    );
    await page.addInitScript(
      (reply) => {
        const request = window.fetch.bind(window);
        let released = false;
        const pending = new Promise<void>((resolve) => {
          window.addEventListener(
            "release-discovery",
            () => {
              released = true;
              resolve();
            },
            { once: true },
          );
        });
        window.fetch = async (input, options) => {
          const url = input instanceof Request ? input.url : String(input);
          if (!url.endsWith("/relay/info")) return request(input, options);
          // RelayerStatus checks again with the discovered key.
          if (released) document.documentElement.dataset.checkedKey = "1";
          await pending;
          return Response.json(reply);
        };
      },
      {
        transport: "private-queue",
        chainId: String(mock.chainId),
        pool: mock.pool,
        submissionKey: mock.relayerSubmissionKey,
      },
    );
    await page.reload();
    const html = page.locator("html");
    const locked = lockedAccount(page);
    const unlock =
      test.info().project.name === "iPhone"
        ? accountDock(page).getByRole("button", { name: "0", exact: true })
        : locked.getByLabel("Device password", { exact: true });
    await expect(html).toHaveAttribute("data-first-frame", "1");
    await expect(locked).toBeAttached();
    await expect(unlock).toBeVisible();
    await unlock.evaluate((control) => {
      const card = document.querySelector(
        ".locked-account-card, .account-lock",
      )!;
      const observer = new MutationObserver(() => {
        if (
          !control.isConnected ||
          !card.isConnected ||
          document.querySelector(".app-shell-held")
        ) {
          document.documentElement.dataset.flashed = "1";
          observer.disconnect();
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class"],
      });
      window.dispatchEvent(new Event("release-discovery"));
    });
    await expect(html).toHaveAttribute("data-checked-key", "1");
    await expect(locked).toBeAttached();
    await expect(unlock).toBeEnabled();
    await expect(html).not.toHaveAttribute("data-flashed");
  });

  test(
    "a delayed Face ID availability check never interrupts manual unlock",
    { tag: "@ios" },
    async ({ page }) => {
      await page.addInitScript(() => {
        document.addEventListener(
          "readystatechange",
          () => {
            const device = document.documentElement.dataset;
            device.biometry = "Face ID";
            if (sessionStorage.getItem("test-credential"))
              device.waitForBiometry = "1";
          },
          { once: true },
        );
      });
      await installPool(page, mock);
      await accountSignup(page).click();
      const dock = accountDock(page);
      await optIntoFaceID(dock);
      await confirmPin(dock);
      await dock.getByRole("button", { name: "Do this later" }).click();
      await expect(dock).toBeHidden();
      await page.reload();
      const html = page.locator("html");
      await expect(
        dock.getByRole("button", { name: "0", exact: true }),
      ).toBeEnabled();
      await expect(html).toHaveAttribute("data-first-frame", "1");
      await enterPin(dock, TEST_PIN.slice(0, 2));
      await page.evaluate(() => {
        delete document.documentElement.dataset.waitForBiometry;
        window.dispatchEvent(new Event("mock-ready"));
        window.dispatchEvent(new Event("focus"));
      });
      await expect(
        dock.getByRole("button", { name: "Unlock with Face ID" }),
      ).toBeEnabled();
      await expect(page.getByTestId("private-balance")).toHaveCount(0);
      await expect(html).not.toHaveAttribute("data-prompts");
      await expect(dock.locator(".pin-dots [data-filled]")).toHaveCount(2);
      await enterPin(dock, TEST_PIN.slice(2));
      await expect(page.getByTestId("private-balance")).toContainText("$0");
    },
  );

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
    await accountSignup(page).click();
    const dock = accountDock(page);
    const ios = info.project.name === "iPhone";
    const start = dock.getByRole("button", { name: "Continue with " + method });
    if (ios) await optIntoFaceID(dock);
    const enroll = () => (ios ? confirmPin(dock) : start.click());
    await page.evaluate(() => {
      document.documentElement.dataset.cancelBiometry = "1";
    });
    await enroll();
    await expect(dock.getByRole("alert")).toContainText("Nothing was changed.");
    await expect(
      ios
        ? dock.getByRole("switch", { name: "Unlock with Face ID" })
        : dock.getByRole("button", { name: "Use a password instead" }),
    ).toBeVisible();
    await page.evaluate(() => {
      delete document.documentElement.dataset.cancelBiometry;
    });
    await enroll();
    await dock.getByRole("button", { name: "Do this later" }).click();
    await expect(dock).toBeHidden();
    if (ios)
      await page.addInitScript(() => {
        document.addEventListener(
          "readystatechange",
          () => {
            document.documentElement.dataset.holdPrompt = "1";
          },
          { once: true },
        );
      });
    await page.reload();
    const html = page.locator("html");
    if (ios) {
      await expect(html).toHaveAttribute("data-prompts", "1");
      await expect(page.locator(".boot-cover img")).toBeVisible();
      await expect(page.getByTestId("private-balance")).toBeHidden();
      await expect(dock).toBeHidden();
      await expect(html).not.toHaveAttribute("data-first-frame");
      await shot(page, "iPhone-FaceID");
      await page.evaluate(() => {
        delete document.documentElement.dataset.holdPrompt;
        window.dispatchEvent(new Event("mock-confirm"));
      });
      await expect(page.getByTestId("private-balance")).toContainText("$0");
      await expect(html).toHaveAttribute("data-first-frame", "1");
      // An explicit lock or focus change never reopens it.
      await openSettings(page, info.project.name);
      await page.getByRole("button", { name: "Lock", exact: true }).click();
      await expect(page.locator(".account-lock")).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(html).toHaveAttribute("data-prompts", "1");
    } else await expect(html).not.toHaveAttribute("data-prompts");
    await expect(lockedAccount(page)).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.cancelBiometry = "1";
    });
    const prompts = (manual: number) =>
      expect(html).toHaveAttribute(
        "data-prompts",
        String(manual + Number(ios)),
      );
    const form = lockedAccount(page);
    const retry = form.getByRole("button", { name: "Unlock with " + method });
    await retry.click();
    await prompts(1);
    await expect(retry).toBeEnabled();
    if (ios)
      await expect(
        dock.getByRole("heading", { name: "Enter your PIN" }),
      ).toBeVisible();
    else await expect(form.getByRole("alert")).toHaveCount(0);
    await expect(form).toBeVisible();
    await page.evaluate(() => {
      delete document.documentElement.dataset.cancelBiometry;
    });
    await retry.click();
    await expect(dock).toBeHidden();
    await prompts(2);
    if (ios) await navigateMobile(page, "Overview");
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
    await prompts(3);
    await expect(confirm.locator(".clear-account-error")).toBeVisible();
    const hasCredential = () =>
      page.evaluate(() => sessionStorage.getItem("test-credential") !== null);
    expect(await hasCredential()).toBe(true);

    // Failed file cleanup must leave the Keychain entry and account intact.
    await page.evaluate(() => {
      delete document.documentElement.dataset.cancelBiometry;
      document.documentElement.dataset.failRemoval = "1";
    });
    if (ios)
      await confirm.getByRole("button", { name: method, exact: true }).click();
    await clear.click();
    await prompts(4);
    if (ios) {
      // Cleanup locks first. Failure must stay visible outside Settings.
      await expect(dock.getByRole("alert")).toHaveText(
        "The account data could not be removed.",
      );
      await expect(confirm).toHaveCount(0);
    } else await expect(confirm.locator(".clear-account-error")).toBeVisible();
    expect(await hasCredential()).toBe(true);
    await page.evaluate(() => {
      delete document.documentElement.dataset.failRemoval;
    });
    if (ios) {
      await enterPin(dock);
      await clear.click();
      await confirm.getByRole("checkbox").check();
    }
    await Promise.all([page.waitForEvent("load"), clear.click()]);
    await expect.poll(hasCredential).toBe(false);
    await expect(accountSignup(page)).toBeVisible();
    await expect(page.locator(".mac-sidebar")).toHaveCount(0);
    await expect(lockedAccount(page)).toHaveCount(0);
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
      .getByRole("button", { name: /^(Back|Close dialog)$/ })
      .click();
    await expect(camera).toHaveCount(0);
  },
);
