import { expect, test, type Page, type Request } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { serveAaveRates } from "./public-rates-fixture";
import { accountWallet } from "./fixtures/account-wallet";
import {
  accountCatalog,
  emptySealPool,
  installPool,
  servePool,
  rpcUrl,
} from "./fixtures/seal-pool";
import {
  accountDock,
  createAccount,
  DEVICE_PASSWORD,
  lockAccount,
  lockedAccount,
  openAccountDock,
  openOverviewDeposit,
  openPage,
  openSandboxDeposit,
  privateAddress,
  readPrivateAddress,
  restoreAccount,
  unlockAccount,
} from "./fixtures/account-setup";
import { fundedSealPool } from "./fixtures/funded-pool";
import { fundedAccount } from "./fixtures/phone-reviews";

/** A Sepolia pool of issuer tokens: no mock markets, so none of the app's test tokens. */
const { mockMarkets: _, ...issuerPool } = mock.walletDeployment;
const issuerAddress = "0x" + "51".repeat(20);
const original = {
  ...mock,
  deploymentId: "test-issuer-positions",
  pool: issuerAddress,
  sealPool: { ...mock.sealPool!, pool: issuerAddress },
  walletDeployment: issuerPool,
};
const mainnet = {
  ...original,
  chainId: 1,
  chainName: "Ethereum",
  deploymentId: "test-mainnet-positions",
  sealPool: { ...original.sealPool, chainId: 1 },
};

test("a phone's Overview has one row of action tiles, and its mobile lock badge follows the account state", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("https://**/*", (route) => route.abort());
  await installPool(page, original);
  await createAccount(page);
  await expect(
    page.getByRole("dialog", { name: "Shield", exact: true }),
  ).toHaveCount(0);

  // A phone's account actions are one row of tiles under the balance, each opening its page.
  const top = page.locator(".overview-top");
  const funding = top.locator(".funding-actions");
  const deposit = funding.getByRole("button", { name: "Shield assets" });
  const share = funding.getByRole("button", { name: "Share address" });
  await expect(share).toBeEnabled();
  expect((await share.boundingBox())!.y).toBe((await deposit.boundingBox())!.y);
  await share.click();
  const address = page.getByRole("dialog", { name: "Your private address" });
  await expect(address).toBeVisible();
  await address.getByRole("button", { name: "Back", exact: true }).click();
  const tiles = top.getByRole("navigation", { name: "Account actions" });
  await expect(tiles).toHaveCount(1);
  await expect(tiles.getByRole("button")).toHaveText([
    "Shield",
    "Swap",
    "Send",
    "Receive",
    "Unshield",
  ]);
  await expect(page.locator(".account-avatar-lock")).toHaveCount(0);

  await lockAccount(page);
  await expect(tiles).toHaveCount(0);
  await expect(page.locator(".topnav-deposit")).toHaveCount(0);
  for (const selector of [".locked-account"]) {
    const glyph = page.locator(`${selector} .account-avatar-lock svg`);
    await expect(glyph).toBeVisible();
    expect((await glyph.boundingBox())?.width).toBeGreaterThanOrEqual(12);
    // Centred in its badge: a header rule once made the badge a block, pinning the glyph top-left.
    const badge = (await page
      .locator(`${selector} .account-avatar-lock`)
      .boundingBox())!;
    const icon = (await glyph.boundingBox())!;
    expect(
      Math.abs(icon.x + icon.width / 2 - (badge.x + badge.width / 2)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(icon.y + icon.height / 2 - (badge.y + badge.height / 2)),
    ).toBeLessThanOrEqual(1);
  }
  if (process.env.SEAL_UX_SHOTS)
    await page.screenshot({
      path: `${process.env.SEAL_UX_SHOTS}/locked-mobile.png`,
    });

  // An account whose address this device doesn't know shows a placeholder person, centred in its
  // circle: a header rule once made the circle a block, pinning the glyph top-left.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("seal-accounts");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("encrypted", "readwrite");
          const store = tx.objectStore("encrypted");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            for (const key of keys.result)
              if (String(key).startsWith("seal:account-profile:"))
                store.put("{}", key);
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  await page.reload();
  const placeholder = page.locator(
    ".locked-account .card-account-avatar .account-avatar-placeholder",
  );
  await expect(placeholder).toBeVisible();
  const circle = (await placeholder.boundingBox())!;
  const person = (await placeholder.locator("> svg").boundingBox())!;
  expect(
    Math.abs(person.x + person.width / 2 - (circle.x + circle.width / 2)),
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(person.y + person.height / 2 - (circle.y + circle.height / 2)),
  ).toBeLessThanOrEqual(1);
  // The picture sits flush in its trigger, not pushed down by the header's text margin.
  const trigger = (await page
    .locator(".locked-account .card-account-avatar")
    .boundingBox())!;
  expect(Math.abs(circle.y - trigger.y)).toBeLessThanOrEqual(1);

  await unlockAccount(page, DEVICE_PASSWORD);
  await expect(page.locator(".account-avatar-lock")).toHaveCount(0);
});

for (const [label, config] of [
  ["original Sepolia", original],
  ["Sepolia with mock markets", mock],
  ["simulated Ethereum mainnet", mainnet],
] as const) {
  test(`SealPool creates a private account and keeps it across a reload without wallet requests on ${label}`, async ({
    page,
    context,
  }) => {
    const wallet = await accountWallet(context);
    await servePool(page, config);
    await page.goto(config === mock ? "/?page=notes" : "/");
    await wallet.chain(page, 1);
    // Reproduce the screenshot with MetaMask already connected on the wrong network.
    if (config === mock) {
      await page
        .getByRole("banner")
        .getByRole("button", { name: "Connect wallet" })
        .click();
      await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Overview", exact: true })
        .click();
    }
    const permissions = wallet.permissions();
    await wallet.lock(page, true);
    await createAccount(page);
    const originalAddress = await privateAddress(page);
    // A reload inside the auto-lock delay keeps the account open: no password, no wallet request.
    await page.reload();
    await openPage(page, "Overview");
    expect(await privateAddress(page)).toBe(originalAddress);
    expect(wallet.permissions()).toBe(permissions);
    expect(wallet.signatures()).toBe(0);
    await wallet.lock(page, false);
    await wallet.account(page, 1);
    await page
      .getByRole("button", { name: "Connect wallet", exact: true })
      .click();
    expect(await readPrivateAddress(page)).toBe(originalAddress);
    await page.getByRole("button", { name: /MetaMask ·/ }).click();
    await page.getByRole("button", { name: "Disconnect wallet" }).click();
    expect(await readPrivateAddress(page)).toBe(originalAddress);
    expect(wallet.signatures()).toBe(0);
  });
}

test("leftover wallet-account data cannot intercept private account creation", async ({
  page,
  context,
}) => {
  const wallet = await accountWallet(context);
  const address = "0x" + "13".repeat(20);
  const scope = `${mock.chainId}:${mock.deploymentId}`;
  await page.addInitScript(
    ({ address, scope }) => {
      const key = `seal:account:v1:${scope}:${address}`;
      localStorage.setItem(key, "old encrypted wallet account");
      localStorage.setItem(
        `seal:active-account:v1:${scope}`,
        JSON.stringify({ address }),
      );
      localStorage.setItem(`seal:device-unlock:${key}`, "revoked:old");
    },
    { address, scope },
  );
  await installPool(page, mock);
  // Nothing on this device can be unlocked, so setup starts from scratch.
  const dock = await openAccountDock(page);
  await expect(
    dock.getByRole("heading", { name: "Create your account" }),
  ).toBeVisible();
  await createAccount(page, { opened: true });
  await privateAddress(page);
  const selected = await page.evaluate(
    (scope) =>
      JSON.parse(localStorage.getItem(`seal:active-account:v1:${scope}`)!),
    scope,
  );
  expect(selected.kind).toBe("private");
  expect(selected.address).not.toBe(address);
  expect(wallet.signatures()).toBe(0);
});

test("the recovery file restores the same SealPool account in a fresh browser without an extension", async ({
  page,
  browser,
  baseURL,
}) => {
  await installPool(page, mock);
  const { password, file } = await createAccount(page);
  const address = await privateAddress(page);
  const fresh = await browser.newContext({ baseURL });
  try {
    const restored = await fresh.newPage();
    await installPool(restored, mock);
    await restored.goto("/?page=settings");
    await restoreAccount(restored, file, password, {
      opener: restored
        .getByRole("region", { name: "Account and backup" })
        .getByRole("button", { name: /Restore with recovery words/ }),
    });
    // Restored and unlocked in this tab (it stays on Settings, where it started); a reload keeps
    // it open, and after a Lock its new device password opens it.
    await expect(
      restored
        .getByRole("region", { name: "Account and backup" })
        .getByRole("button", { name: "Lock", exact: true }),
    ).toBeVisible();
    await restored
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name: "Overview", exact: true })
      .click();
    expect(await privateAddress(restored)).toBe(address);
    await restored.reload();
    await openPage(restored, "Overview");
    expect(await privateAddress(restored)).toBe(address);
    await lockAccount(restored);
    await unlockAccount(restored, password);
    expect(await privateAddress(restored)).toBe(address);
  } finally {
    await fresh.close();
  }
});

test("Sepolia opens from the limit-order ticket and keeps its amounts through account setup", async ({
  page,
  context,
}) => {
  const wallet = await accountWallet(context);
  await servePool(page, mock);
  await page.goto("/?page=notes");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Swap", exact: true })
    .click();
  await page.getByRole("button", { name: "Limit", exact: true }).click();
  await page.getByLabel("Swap amount", { exact: true }).fill("15");
  await page.getByLabel("Buy amount (minimum receive)").fill("14.123456");
  // Setup is the only visible task. The draft comes back when it finishes.
  const opener = page.locator(".swap-page-review");
  await opener.click();
  await expect(accountDock(page)).toBeVisible();
  await expect(page.locator(".swap-page-ticket")).toBeHidden();
  await createAccount(page, { opened: true });
  await expect(page.getByLabel("Swap amount", { exact: true })).toHaveValue(
    "15",
  );
  await expect(page.getByLabel("Buy amount (minimum receive)")).toHaveValue(
    "14.123456",
  );
  await expect(page.locator(".status-banner, .position-feedback")).toHaveCount(
    0,
  );
  // Visiting Shield never reuses the swap amount as a deposit.
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Shield funds" })
    .click();
  await expect(
    page.locator(".shield-card").getByLabel("Amount", { exact: true }),
  ).toHaveValue("");
  await expect(page.locator(".swap-page-ticket")).toBeHidden();
  await openPage(page, "Swap");
  await expect(page.getByLabel("Swap amount", { exact: true })).toHaveValue(
    "15",
  );
  await expect(page.getByLabel("Buy amount (minimum receive)")).toHaveValue(
    "14.123456",
  );
  // Selecting the current tab again must not replay the old draft.
  await page.getByLabel("Swap amount", { exact: true }).fill("17");
  await openPage(page, "Swap");
  await expect(page.getByLabel("Swap amount", { exact: true })).toHaveValue(
    "17",
  );
  // A new account holds no USDC: the order asks nothing of a relayer and says why.
  await expect(
    page.getByRole("button", {
      name: "Insufficient USDC balance",
      exact: true,
    }),
  ).toBeDisabled();
  expect(wallet.permissions()).toBe(0);
  expect(wallet.signatures()).toBe(0);
});

test("a second tab takes the account over and keeps the funding wallet usable while syncing", async ({
  page,
  context,
}, info) => {
  const extension = await accountWallet(context);
  await installPool(page, mock);
  await createAccount(page);
  const address = await privateAddress(page);
  // A new tab finds the account open in the first: it moves here without the password.
  const next = await context.newPage();
  await installPool(next, mock);
  const elsewhere = lockedAccount(next);
  await expect(elsewhere).toContainText("Open in this tab");
  await expect(
    next.getByRole("button", { name: "Open in this tab" }),
  ).toHaveCount(1);
  await expect(
    next.getByRole("dialog", { name: "Account open in another tab" }),
  ).toHaveCount(0);
  await expect(accountDock(next)).toHaveCount(0);
  await next.screenshot({ path: info.outputPath("tab-handoff.png") });
  let resume!: () => void;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  // The finalized block read can share one JSON-RPC batch with other startup reads.
  const finalized = (request: Request) => {
    const body = request.postDataJSON();
    return (Array.isArray(body) ? body : [body]).some(
      (call) =>
        call?.method === "eth_getBlockByNumber" &&
        call.params[0] === "finalized",
    );
  };
  const sync = next.waitForRequest(
    (request) => request.url() === rpcUrl && finalized(request),
  );
  await next.route(rpcUrl, async (route) => {
    if (finalized(route.request())) await hold;
    return route.fallback();
  });
  try {
    await elsewhere.getByRole("button", { name: "Open in this tab" }).click();
    await sync;
    await expect(elsewhere).toHaveCount(0);
    await expect(accountDock(next)).toHaveCount(0);
    const connect = next.getByRole("button", {
      name: "Connect wallet",
      exact: true,
    });
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect(
      next.getByRole("button", { name: /MetaMask ·/ }),
    ).toBeEnabled();
  } finally {
    resume();
  }
  // The first tab let go instead of both writing the same account.
  await openPage(page, "Overview");
  await expect(
    page.getByRole("button", { name: "Open in this tab" }),
  ).toBeVisible();
  expect(await privateAddress(next)).toBe(address);
  expect(extension.signatures()).toBe(0);
});

test("Overview keeps the balance full width on a failed first sync and the seal opens Shield after refresh", async ({
  page,
}) => {
  await installPool(page, mock);
  let failed = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  await page.route(rpcUrl, async (route) => {
    if (!failed) return route.fallback();
    await pending;
    return route.abort("internetdisconnected");
  });
  await createAccount(page);
  // Without saved figures, as on an account restored from its words: a new one opens at zero.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("seal:account-rates:")) localStorage.removeItem(key);
  });
  failed = true;
  // The unlock outlasts a reload.
  await page.reload();
  const top = page.locator(".overview-top");
  const balance = top.locator(".balance-card");
  const assets = page.locator(".assets-panel");
  try {
    await expect(page.getByTestId("balance-sync")).toBeVisible();
    await expect(page.locator(".signup-wave")).toHaveCount(0);
    const heading = (await assets.locator(".panel-heading").boundingBox())!;
    const rows = assets.locator(".asset-loading-row");
    await expect(rows).toHaveCount(2);
    const first = (await rows.first().boundingBox())!;
    expect(first.y).toBeGreaterThanOrEqual(heading.y + heading.height - 1);
    expect(first.y - heading.y - heading.height).toBeLessThan(40);
  } finally {
    release();
  }
  await expect(page.getByTestId("private-balance")).toHaveText(
    "RPCs are currently unavailable",
    { timeout: 30000 },
  );
  await expect(top.locator(".peace-card, .balance-retry")).toHaveCount(0);
  await expect(
    page.getByRole("dialog", { name: "Request status" }),
  ).toHaveCount(0);
  expect((await balance.boundingBox())!.width).toBeCloseTo(
    (await top.boundingBox())!.width,
    0,
  );
  failed = false;
  await assets.getByRole("button", { name: "Refresh balances" }).click();
  await expect(page.getByTestId("private-balance")).toContainText("$0");
  await expect(
    top.getByRole("heading", { name: "Add funds to your account" }),
  ).toBeVisible();
  await top.getByRole("button", { name: "Share address", exact: true }).click();
  const address = page.getByRole("dialog", { name: "Your private address" });
  await expect(
    address.getByRole("button", { name: "My address", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await address.getByRole("button", { name: "Close dialog" }).click();
  const card = top.getByRole("button", { name: "Shield assets", exact: true });
  const header = page
    .getByRole("banner")
    .getByRole("button", { name: "Shield funds", exact: true });
  for (const opener of [card, header]) {
    await opener.click();
    await expect(
      page
        .locator(".shield-page .shield-card")
        .getByRole("tab", { name: "Shield", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#shield-amount")).toBeVisible();
    await expect(
      page.getByRole("dialog", { name: "Shield", exact: true }),
    ).toHaveCount(0);
    await openPage(page, "Overview");
    await expect(card).toBeVisible();
  }
});

test("Desktop signup leaves the account open until Shield opens the token picker", async ({
  page,
  context,
}) => {
  const wallet = await accountWallet(context);
  await installPool(page, mock);
  // Shielding previews Aave shares. Provide matching assets and supply.
  await fundedSealPool(page, mock, []);
  await expect(page.getByLabel("Amount to shield")).toHaveCount(0);
  const banner = page.getByRole("banner");
  const deposit = banner.getByRole("button", {
    name: "Shield funds",
    exact: true,
  });
  await expect(deposit).toHaveCount(0);
  await createAccount(page, {
    opener: page.getByRole("button", { name: "Create account", exact: true }),
  });
  const modal = page.getByRole("dialog", { name: "Shield", exact: true });
  await expect(deposit).toBeVisible();
  await expect(modal).toHaveCount(0);
  await openOverviewDeposit(page);
  await expect(deposit).toBeVisible();
  await modal.evaluate((dialog) =>
    dialog.setAttribute("data-deposit-dialog", "original"),
  );
  await modal.getByRole("button", { name: "Select asset" }).click();
  await modal.getByRole("textbox", { name: "Search assets" }).fill("USDT");
  await modal.getByRole("option", { name: /USDT/ }).click();
  // Aave is the default destination; Idle sits behind Advanced.
  await expect(modal).toContainText("Earns yield on Aave");
  await modal.getByLabel("Amount to shield").fill("12.34");
  await expect(
    modal.getByRole("button", { name: "Connect wallet" }),
  ).toBeEnabled();
  await expect(modal.getByRole("button", { name: "Select asset" })).toHaveText(
    "USDT",
  );
  await modal.getByRole("button", { name: "Connect wallet" }).click();
  await modal
    .getByRole("button", { name: "Review shielding", exact: true })
    .click();
  const review = page.getByRole("dialog", {
    name: "Review shielding",
    exact: true,
  });
  await expect(review).toHaveAttribute("data-deposit-dialog", "original");
  await expect(review).toContainText("12.34 USDT");
  await expect(review).toContainText("Private account · Aave");
  await expect(
    review.locator(".swap-detail").filter({ hasText: "You receive" }),
  ).toContainText("12.34 USDT");
  await expect(review).not.toContainText(/Minimum shares|Share tolerance/);
  await expect(
    review.locator(".swap-detail").filter({ hasText: "Token approval" }),
  ).toContainText("Required");
  await expect(
    review.getByRole("button", { name: "Confirm shielding", exact: true }),
  ).toBeInViewport();
  // The docked review grows with its content; it never scrolls on its own.
  const scrollsOnItsOwn = () =>
    review.evaluate((panel) => panel.scrollHeight > panel.clientHeight + 1);
  expect(await scrollsOnItsOwn()).toBe(false);

  await page.setViewportSize({ width: 390, height: 844 });
  // On a phone the review is one column: the amount being confirmed comes
  // first, then the confirmation. Both must be reachable.
  const amount = review.locator(".review-amount");
  await expect(amount).toBeVisible();
  await expect(amount).toContainText("12.34 USDT");
  await amount.scrollIntoViewIfNeeded();
  await expect(amount).toBeInViewport();
  const confirm = review.getByRole("button", {
    name: "Confirm shielding",
    exact: true,
  });
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport();
  expect((await confirm.boundingBox())!.y).toBeGreaterThan(
    (await amount.boundingBox())!.y,
  );
  expect(await scrollsOnItsOwn()).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  // Back returns to the form with the original amount.
  await expect(
    review.getByRole("button", { name: /^(Cancel|Edit details)$/ }),
  ).toHaveCount(0);
  await review.getByRole("button", { name: "Back", exact: true }).click();
  await expect(modal.getByLabel("Amount to shield")).toHaveValue("12.34");
  await expect(modal).toContainText("Earns yield on Aave");
  await modal.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByLabel("Amount to shield")).toHaveCount(0);
  expect(wallet.signatures()).toBe(0);
});

test("Shielded transfer cards open send, receive and a shareable address", async ({
  page,
}) => {
  await installPool(page, mock);
  await createAccount(page);
  const address = await privateAddress(page);
  await expect(
    page.getByRole("heading", { name: "Your transfers" }),
  ).toBeVisible();
  await expect(
    page.getByText("Transfers you send or receive appear here"),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Your private address" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Open a transfer", exact: true })
    .click();
  const receive = page.getByRole("dialog", { name: "Receive a transfer" });
  const pasted = receive.getByRole("textbox", { name: "Payment link or file" });
  await expect(pasted).toHaveAttribute(
    "placeholder",
    "Paste a payment link or drop a file",
  );
  await pasted.fill("null");
  await receive
    .getByRole("button", { name: "Import payment", exact: true })
    .click();
  await expect(receive).toContainText(
    "This isn’t a SEAL payment file. Choose the file the sender gave you.",
  );
  await receive.getByRole("button", { name: "Back to transfer" }).click();
  // A file of an older format.
  await pasted.fill(
    JSON.stringify({
      version: 1,
      pool: mock.pool,
      chainId: String(mock.chainId),
      payload: `0x01${"ab".repeat(1501)}`,
      commitment: "123",
      deliveryHash: "456",
    }),
  );
  await receive
    .getByRole("button", { name: "Import payment", exact: true })
    .click();
  await expect(receive).toContainText(
    "This payment file uses an unsupported format. Ask the sender for a new one.",
  );
  await receive.getByRole("button", { name: "Back to transfer" }).click();
  // A payment link, as a chat delivers it: another origin, spaces and line breaks around it.
  const { paymentLinkUrl } = await import("../src/seal-payments");
  const { examplePaymentFile } = await import(
    "../test-support/payment-recipient"
  );
  const file = examplePaymentFile(
    mock.chainId,
    mock.pool,
    mock.sealPool!.positions[0].id,
  );
  const expiresAt = Date.now() + 86_400_000;
  // A payment to another address, `#payment=`: refused in plain words on another network, and
  // on this one for not being this account's.
  const { linkSk: _, ...rest } = file;
  const pending = { ...rest, kind: "pending" as const };
  for (const [payment, refusal] of [
    [
      { ...pending, chainId: 1 },
      "This payment was sent on Ethereum. Switch to Ethereum with the same account to claim it.",
    ],
    [pending, "The payment is addressed to another account"],
  ] as const) {
    await pasted.fill(
      paymentLinkUrl(payment, undefined, "https://app.sealpool.app/"),
    );
    await receive
      .getByRole("button", { name: "Import payment", exact: true })
      .click();
    await expect(receive).toContainText(refusal);
    await receive.getByRole("button", { name: "Back to transfer" }).click();
  }
  const url = paymentLinkUrl(file, expiresAt, "https://preview.example.test/");
  await pasted.fill(`\n  ${url.slice(0, 120)}\n${url.slice(120)}  \n`);
  await receive
    .getByRole("button", { name: "Import payment", exact: true })
    .click();
  // The link's claim opens, as when the link itself is opened.
  const claim = page.getByRole("dialog", { name: "Claim a payment" });
  await expect(claim).toBeVisible();
  await expect(claim).toContainText("Payment link");
  await expect(receive).toHaveCount(0);
  await claim.getByRole("button", { name: "Close dialog" }).first().click();
  await expect(claim).toHaveCount(0);
  await page
    .getByRole("button", { name: "Open a transfer", exact: true })
    .click();
  await receive
    .getByRole("button", { name: "My address", exact: true })
    .click();
  await expect(
    page.getByRole("img", { name: "Scan to send to your SEAL address" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  // An address link opens the send panel with the recipient filled in.
  await page.evaluate((a) => {
    location.hash = "send=" + encodeURIComponent(a);
  }, address);
  const send = page.getByRole("dialog", { name: "Send privately" });
  await expect(send.getByLabel("Recipient SEAL address")).toHaveValue(address);
  await expect(
    send.getByRole("button", { name: "Scan SEAL address QR code" }),
  ).toBeVisible();
  await send.getByRole("button", { name: "Close dialog" }).click();
  await page
    .getByRole("button", { name: "Request payment", exact: true })
    .click();
  const request = page.getByRole("dialog", { name: "Request a payment" });
  await request.getByLabel("Amount to request").fill("12.5");
  await request.getByRole("button", { name: "Create payment link" }).click();
  const link = new URL(
    await request.getByLabel("Payment request link").inputValue(),
  );
  expect(link.searchParams.get("deployment")).toBe(mock.deploymentId);
  await request.getByRole("button", { name: "Close dialog" }).click();
  await page.evaluate((hash) => {
    location.hash = hash;
  }, link.hash);
  await expect(send.getByLabel("Recipient SEAL address")).toHaveValue(address);
  await expect(send.getByLabel("Amount to send")).toHaveValue("12.5");
});

test("A landing draft opens its form after unlock, once, behind the recovery-file check", async ({
  page,
}) => {
  await installPool(page, mock);
  // Saved, but not yet checked: deposits wait for the check.
  await createAccount(page, { skipCheck: true });
  /** "Continue in the app" opens a new tab on the app with the draft in its fragment. */
  const open = async (hash: string) => {
    await lockAccount(page);
    const url = new URL("/" + hash, page.url()).href;
    // Enter the wallet as a new document, as the landing page does.
    await page.goto("about:blank");
    await page.goto(url);
  };
  const dock = accountDock(page);
  const locked = lockedAccount(page);
  const unlock = async () => {
    await locked
      .getByLabel("Device password", { exact: true })
      .fill(DEVICE_PASSWORD);
    await locked.getByRole("button", { name: "Unlock", exact: true }).click();
  };
  const synced = page.getByRole("button", {
    name: "Refresh balances",
    exact: true,
  });

  // A locked account shows unlock first, then the withdrawal it prepared.
  await open("#action=action=withdraw&asset=USDC&amount=5");
  await expect(
    locked.getByLabel("Device password", { exact: true }),
  ).toBeVisible();
  // Read once: the fragment is gone, so a reload or Back never fills it again.
  await expect(page).toHaveURL(/:\d+\/$/);
  await unlock();
  const withdraw = page.getByRole("dialog", { name: "Unshield", exact: true });
  await expect(withdraw.getByLabel("Amount to receive")).toHaveValue("5");
  await expect(
    withdraw.getByRole("button", { name: "Select asset" }),
  ).toHaveText("USDC");
  // No default destination: the person chooses where a withdrawal goes.
  await expect(withdraw).toContainText("Choose a wallet");
  // Another address, typed in, is chosen with "Use". It sits inside the withdraw form, so it
  // must not be a form of its own: a nested form's submit never reaches the app.
  await withdraw.getByText("Choose a wallet").click();
  await withdraw.getByRole("button", { name: "Another address" }).click();
  const destination = "0x000000000000000000000000000000000000dead";
  await withdraw
    .getByLabel("Wallet address", { exact: true })
    .fill(destination);
  await withdraw.getByRole("button", { name: "Use", exact: true }).click();
  await expect(withdraw.getByLabel("Wallet address")).toHaveCount(0);
  await expect(withdraw).not.toContainText("Choose a wallet");
  // Search both keys and values for the destination, with or without its 0x
  // prefix. Four hex digits like "dead" occur by chance in encrypted data.
  expect(
    await page.evaluate(
      (address) =>
        Object.entries(localStorage).some(([key, value]) =>
          [key, value].some((part) => part.toLowerCase().includes(address)),
        ),
      destination.slice(2),
    ),
  ).toBe(false);
  await expect(page).toHaveURL(/:\d+\/$/);

  // A deposit draft shows the recovery-file check before the filled form.
  await open("#action=action=deposit&asset=USDT&amount=12.34");
  await unlock();
  await expect(
    dock.getByRole("heading", { name: "Recovery words", exact: true }),
  ).toBeVisible();
  const deposit = page.getByRole("dialog", { name: "Shield", exact: true });
  await expect(deposit).toHaveCount(0);
  await dock.getByRole("button", { name: "Close dialog" }).click();
  await expect(deposit.getByLabel("Amount to shield")).toHaveValue("12.34");
  await expect(
    deposit.getByRole("button", { name: "Select asset" }),
  ).toHaveText("USDT");

  // Leaving the Overview without unlocking drops the draft; a later unlock opens nothing.
  await open("#action=action=send&asset=USDC&amount=1");
  await expect(locked).toBeVisible();
  await openPage(page, "Pool");
  await expect(dock).toHaveCount(0);
  await openPage(page, "Overview");
  await unlockAccount(page);
  await expect(synced).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // A draft for an asset this network lacks is no draft: the URL is left alone.
  const hash = "#action=action=deposit&asset=NOPE&amount=1";
  await open(hash);
  await expect(locked).toBeVisible();
  expect(new URL(page.url()).hash).toBe(hash);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

async function claimLink(page: Page, deployment = mock) {
  await installPool(page, deployment);
  // Let the initial page load its modules before following the link in WebKit.
  await expect(page.locator(".account-signup")).toBeVisible();
  const { paymentLinkUrl } = await import("../src/seal-payments");
  const { examplePaymentFile } = await import(
    "../test-support/payment-recipient"
  );
  const urlText = paymentLinkUrl(
    examplePaymentFile(
      deployment.chainId,
      deployment.pool,
      deployment.sealPool!.positions[0].id,
    ),
    Date.now() + 86_400_000,
    page.url(),
  );
  return new URL(urlText);
}

for (const [name, deployment] of [
  ["Sepolia", mock],
  ["Ethereum", mainnet],
] as const) {
  test(`a phone creating an account to claim on ${name} keeps the right recovery step`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto((await claimLink(page, deployment)).href);
    const panel = page.getByRole("dialog", { name: "Claim a payment" });
    await panel
      .getByRole("button", { name: "Create an account to claim" })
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
    if (name === "Ethereum") {
      await expect(
        dock.getByRole("heading", { name: "Back up your recovery words" }),
      ).toBeVisible({ timeout: 30000 });
      return;
    }
    await expect(dock).toHaveCount(0, { timeout: 30000 });
    await expect(
      panel.getByRole("button", {
        name: /^(Claim to my balance|Connect wallet to claim)$/,
      }),
    ).toBeVisible();
    await expect(panel.locator(".recovery-notice")).toHaveCount(0);
    await expect(page.getByLabel("Setup code", { exact: true })).toHaveCount(0);
    // Skipping this prompt never marks the recovery file as checked.
    await panel.getByRole("button", { name: "Back" }).click();
    await page.getByRole("tab", { name: "Receive", exact: true }).click();
    await expect(page.locator(".main-column > .recovery-notice")).toContainText(
      "Save and check",
    );
  });
}

test("a transfer review keeps its column height without a resize loop", async ({
  page,
}) => {
  await page.goto((await claimLink(page)).href);
  const panel = page.getByRole("dialog", { name: "Claim a payment" });
  await expect(panel).toBeVisible();
  // Reproduce a fractional row height during expansion, independent of font metrics.
  const result = await panel.evaluate(async (element) => {
    const column = element.closest<HTMLElement>(".shield-side")!;
    const errors: string[] = [];
    window.addEventListener("error", (event) => {
      if (event.message.includes("ResizeObserver")) errors.push(event.message);
    });
    const height = Math.ceil(column.getBoundingClientRect().height) + 320.75;
    column.style.minHeight = height + "px";
    await new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    );
    return { height, actual: element.getBoundingClientRect().height, errors };
  });
  expect(result.errors).toEqual([]);
  expect(result.actual).toBe(result.height);
});

test("a payment link naming /app opens the app at the root with its query and fragment unchanged", async ({
  page,
}) => {
  const link = await claimLink(page);
  // New links open the app at the root.
  expect(link.pathname).toBe("/");
  // Older links name /app, sometimes with a query.
  const search = `?deployment=${mock.deploymentId}&from=a%20b`;
  const older = `${link.origin}/app${search}${link.hash}`;
  // Every address the page moves to, recorded before the app reads its fragment.
  await page.addInitScript(() => {
    const moves: string[] = ((window as any).__moves = []);
    const replace = history.replaceState.bind(history);
    history.replaceState = (state, unused, url) => {
      moves.push(String(url));
      replace(state, unused, url);
    };
  });
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(older);
  const panel = page.getByRole("dialog", { name: "Claim a payment" });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Payment link");
  const moves: string[] = await page.evaluate(() => (window as any).__moves);
  // The browser moves from /app to the root, query and fragment byte for byte.
  expect(moves[0]).toBe("/" + search + link.hash);
  expect(moves.some((move) => move.startsWith("/app"))).toBe(false);
  // The app then takes the code out of the address bar; the query stays.
  const now = new URL(page.url());
  expect(now.pathname).toBe("/");
  expect(now.search).toBe(search);
  expect(now.hash).toBe("");
  // No request, the first page load included, carries the code.
  const code = link.hash.slice("#claim=".length);
  expect(code.length).toBeGreaterThan(100);
  expect(requests.filter((url) => url.includes(code))).toEqual([]);
});

test("Order settings live in the ticket's own settings, in every order type, on a desktop and a phone", async ({
  page,
}) => {
  await servePool(page, mock);
  await page.goto("/?page=notes");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Swap", exact: true })
    .click();
  const ticket = page.locator(".swap-page-ticket");
  // The old "Order settings" disclosure opened a panel the page hid while a review or a
  // deposit sat beside the ticket, and below the fold on a phone: it is gone.
  await expect(
    page.getByRole("button", { name: "Order settings", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("complementary", { name: "Advanced order settings" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Limit", exact: true }).click();
  await page.getByLabel("Swap amount", { exact: true }).fill("25");
  await page.getByLabel("Buy amount (minimum receive)").fill("24.5");
  const toggle = ticket.getByRole("button", {
    name: "Swap settings",
    exact: true,
  });
  await toggle.click();
  const settings = page.getByRole("dialog", { name: "Swap settings" });
  await expect(settings).toBeVisible();
  // A limit order names its own price: no slippage, only where received assets go.
  await expect(
    settings.getByLabel("Custom maximum slippage (%)", { exact: true }),
  ).toHaveCount(0);
  // Received assets earn yield unless the order opts out.
  const earn = settings.getByRole("switch", {
    name: /^Earn yield on received assets/,
  });
  await expect(earn).toBeChecked();
  await earn.click();
  await expect(earn).not.toBeChecked();
  await expect(ticket).toContainText("Exact, after fees");
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(toggle).toBeFocused();
  const expiry = ticket
    .getByRole("group", { name: "Expiry", exact: true })
    .getByRole("button", { name: "1 day", exact: true });
  await expiry.click();
  await expect(expiry).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Buy amount (minimum receive)")).toHaveValue(
    "24.5",
  );
  // Private quotes: the same settings, with slippage, and the choice kept.
  await page
    .getByRole("button", { name: "Private quotes", exact: true })
    .click();
  await toggle.click();
  await expect(
    settings.getByLabel("Custom maximum slippage (%)", { exact: true }),
  ).toBeVisible();
  await expect(earn).not.toBeChecked();
  await earn.click();
  await expect(earn).toBeChecked();
  await page.keyboard.press("Escape");
  // On a phone the settings open inside the screen, above the bottom navigation.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Limit", exact: true }).click();
  await toggle.click();
  await expect(settings).toBeVisible();
  const box = (await settings.boundingBox())!;
  const nav = (await page
    .getByRole("navigation", { name: "Mobile navigation" })
    .boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(nav.y);
  await expect(earn).toBeChecked();
  await expect(expiry).toHaveAttribute("aria-pressed", "true");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("Settings allows the Sepolia test-token guardian to mint without opening a private account", async ({
  page,
  context,
}) => {
  const wallet = await accountWallet(context);
  await servePool(page, mock, wallet.addresses[0]);
  await page.goto("/?page=settings");
  const tools = page.getByRole("region", { name: "Test tokens" });
  await tools
    .getByRole("button", { name: "Connect wallet", exact: true })
    .click();
  const mint = tools.getByRole("button", {
    name: "Mint test USDC",
    exact: true,
  });
  const recipient = tools.getByRole("textbox", {
    name: "Recipient (optional)",
    exact: true,
  });
  await expect(recipient).toHaveAttribute("placeholder", wallet.addresses[0]);
  await expect(mint).toBeDisabled();
  await tools.getByRole("textbox", { name: "Amount to mint" }).fill("123.45");
  await expect(mint).toBeEnabled();
  await recipient.fill("not an address");
  await expect(mint).toBeDisabled();
  await recipient.fill(wallet.addresses[1]);
  await expect(mint).toBeEnabled();
  expect(wallet.signatures()).toBe(0);
});

test("Ordinary Sepolia wallets can wrap ETH and issuer-token deployments hide test tools", async ({
  page,
  context,
}) => {
  const wallet = await accountWallet(context);
  await servePool(page, mock, wallet.addresses[1]);
  await page.goto("/?page=settings");
  const tools = page.getByRole("region", { name: "Test tokens" });
  await tools
    .getByRole("button", { name: "Connect wallet", exact: true })
    .click();
  await expect(tools.getByRole("status")).toContainText(
    "Only the Sepolia test-token guardian",
  );
  await expect(
    tools.getByRole("button", { name: "Mint test USDC" }),
  ).toBeDisabled();
  await tools.getByRole("button", { name: "Select test token" }).click();
  await page.getByRole("option", { name: /^WETH/ }).click();
  await tools
    .getByRole("textbox", { name: "Sepolia ETH to wrap" })
    .fill("0.01");
  await expect(
    tools.getByRole("button", { name: "Wrap Sepolia ETH" }),
  ).toBeEnabled();
  expect(wallet.signatures()).toBe(0);
  const issuer = await context.newPage();
  await servePool(issuer, original);
  await issuer.goto("/?page=settings");
  await expect(issuer.getByRole("region", { name: "Test tokens" })).toHaveCount(
    0,
  );
});

test("Sepolia uses one menu option and opens the mintable pool from remembered and explicit routes", async ({
  page,
  context,
}) => {
  const wallet = await accountWallet(context);
  await page.addInitScript(
    (deploymentId) =>
      localStorage.setItem("seal:selected-deployment", deploymentId),
    original.deploymentId,
  );
  await page.route(accountCatalog, (route) =>
    route.fulfill({
      json: {
        kind: "seal-deployments",
        version: 1,
        defaultDeploymentId: mock.deploymentId,
        deployments: [
          { ...original, rpcUrl },
          { ...mock, rpcUrl },
        ],
      },
    }),
  );
  await emptySealPool(page, mock, wallet.addresses[0]);
  await page.goto("/?page=notes");
  await page
    .getByRole("button", { name: "Network: Sepolia", exact: true })
    .click();
  const sepolia = page.getByRole("menuitemradio", { name: /^Sepolia/ });
  await expect(sepolia).toHaveCount(1);
  await expect(sepolia).toHaveAttribute("aria-checked", "true");
  await expect(sepolia).not.toContainText("mock markets");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const tools = page.getByRole("region", { name: "Test tokens" });
  await expect(
    tools.getByRole("button", { name: "Connect wallet" }),
  ).toBeVisible();

  await page.goto(`/?deployment=${original.deploymentId}&page=settings`);
  const switchPool = tools.getByRole("link", {
    name: "Open Sepolia test tokens",
  });
  await expect(switchPool).toBeVisible();
  await switchPool.click();
  await tools.getByRole("button", { name: "Connect wallet" }).click();
  await tools.getByRole("textbox", { name: "Amount to mint" }).fill("100");
  await expect(
    tools.getByRole("button", { name: "Mint test USDC" }),
  ).toBeEnabled();
  expect(wallet.signatures()).toBe(0);
});

for (const [width, theme] of [
  [1440, "blue"],
  [390, "blue"],
  [360, "dark"],
] as const) {
  test(`Sandbox and Sepolia share page and transaction layouts at ${width}px in ${theme}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(
      (value) => localStorage.setItem("seal:appearance", value),
      theme,
    );
    // This comparison never contacts live RPCs or requests wallet signatures.
    await page.route("https://**/*", (route) => route.abort());
    await serveAaveRates(page);
    await installPool(page, mock);
    const title = page.getByRole("banner").getByRole("heading", { level: 1 });
    const navigate = async (name: string) => {
      await openPage(page, name);
      await expect(title).toHaveText(name);
    };
    const presentation = async (selector: string) =>
      page.locator(selector).evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          width: Math.round(element.getBoundingClientRect().width),
          padding: style.padding,
          radius: style.borderRadius,
          font: style.fontSize,
          gap: style.columnGap,
        };
      });
    const layouts = [];
    for (const mode of ["sandbox", "sepolia"]) {
      await page.goto(mode === "sandbox" ? "/sandbox" : "/");
      await page.evaluate(() => document.fonts.ready);
      if (mode === "sepolia") {
        await createAccount(page, {
          opener: page.getByRole("button", {
            name: "Create account",
            exact: true,
          }),
        });
        const opened = page.getByRole("dialog", {
          name: "Shield",
          exact: true,
        });
        await expect(opened).toHaveCount(0);
      }
      await expect(title).toHaveText("Overview");
      const layout: Record<string, unknown> = {};
      for (const name of [
        "Shield",
        "Swap",
        "Shielded transfers",
        "Activity",
        "Pool",
        "Settings",
      ]) {
        await navigate(name);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        if (name === "Swap")
          layout.swap = await presentation(".swap-page-ticket");
      }
      if (mode === "sandbox") await openSandboxDeposit(page);
      else await openOverviewDeposit(page);
      for (const action of ["Shield", "Unshield"]) {
        if (action !== "Shield")
          await page.getByRole("tab", { name: action, exact: true }).click();
        await expect(
          page.locator('[role="dialog"] .funds-amount-field input'),
        ).toBeVisible();
        const { width: fieldWidth, ...field } = await presentation(
          '[role="dialog"] .funds-amount-field input',
        );
        // MAX and the currency prefix depend on the available balance and units.
        expect(fieldWidth).toBeGreaterThan(100);
        expect(field.font).toBe(width < 760 ? "32px" : "30px");
        layout[action] = {
          dialog: await presentation('[role="dialog"]'),
          input: await presentation(
            '[role="dialog"] .funds-amount-field .amount-input',
          ),
          field,
        };
        // Docked panels are one column at every width: costs follow the amount.
        const amount = (await page
          .locator('[role="dialog"] .funds-amount-field input')
          .boundingBox())!;
        const costs = (await page
          .getByRole("dialog")
          .getByRole("complementary", { name: "Transaction review" })
          .boundingBox())!;
        expect(costs.y).toBeGreaterThanOrEqual(amount.y + amount.height);
        await page.screenshot({
          path: info.outputPath(`${mode}-${action}-${width}.png`),
        });
      }
      await page
        .getByRole("dialog", { name: "Unshield", exact: true })
        .getByRole("button", {
          name: width <= 760 ? "Back" : "Close dialog",
          exact: true,
        })
        .click();
      layouts.push(layout);
    }
    expect(layouts[1]).toEqual(layouts[0]);
  });
}

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

/** Every time a balance reads as zero or empty, from the page's first paint. */
async function watchZeroBalances(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { zeroBalances: string[] }).zeroBalances = seen;
    const zero: [string, RegExp][] = [
      ['[data-testid="private-balance"]', /^\$0\.00/],
      [".shield-max", /^Private: \$0\.00$/],
      [".shield-balance", /^Shielded: \$0\.00(?![.\d])/],
      [".swap-balance", /^Balance: 0(\.0+)?(?![.\d])/],
      [".assets-panel", /No assets deposited yet/],
      [".app-shell", /Add funds to your account/],
    ];
    const check = () => {
      for (const [selector, pattern] of zero)
        for (const element of document.querySelectorAll(selector)) {
          const text = element.textContent?.trim() ?? "";
          if (pattern.test(text))
            seen.push(`${selector}: ${text.slice(0, 80)}`);
        }
    };
    new MutationObserver(check).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { zeroBalances: string[] }).zeroBalances,
    );
}

test("an unlocked account shows its saved balance at once and never zero while it syncs", async ({
  page,
}) => {
  // In Aave, so the vault can earn between the saved figures and the synced ones.
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "aave",
  )!;
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await installPool(page, mock);
  // 25 USDC of shares in one saved note.
  const commitment = await page.evaluate(
    async ({ config, position }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(config, position, "25000000000000");
    },
    { config: { ...mock, rpcUrl }, position: usdc.id },
  );
  const chain = await fundedSealPool(page, mock, BigInt(commitment));
  const balance = page.getByTestId("private-balance");
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const go = (name: string) =>
    nav.getByRole("button", { name, exact: true }).click();
  const zeros = await watchZeroBalances(page);
  // No sync has saved this account yet: until its first one finishes, the balance is loading.
  chain.hold();
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  await expect(page.getByTestId("private-balance-skeleton")).toBeVisible();
  await expect(page.getByTestId("asset-USDC")).toHaveCount(0);
  chain.release();
  await expect(balance).toHaveText(/^\$25\.00/);
  await expect(
    page.getByRole("button", { name: "Refresh balances", exact: true }),
  ).toBeVisible();
  expect(await zeros()).toEqual([]);

  // Next visit: the chain's logs and vault totals don't answer until released, and the vault
  // has earned meanwhile, so the synced balance differs from the saved one.
  chain.hold();
  chain.earn(1004_000000n);
  // A reload inside the auto-lock delay reopens it by itself.
  await page.reload();
  // The account file's own figures, before the chain's logs or vault totals answer.
  await expect(balance).toHaveText(/^\$25\.00/);
  // Beside the balance, a badge says it is syncing; the status line names the saved figures.
  const syncBadge = page.getByTestId("balance-sync");
  await expect(syncBadge).toHaveText("Syncing");
  const card = page.locator(".balance-card .earning-status");
  await expect(card).toContainText("Saved balance");
  await expect(page.getByTestId("asset-USDC")).toContainText("$25.00");
  await go("Shield");
  await page.getByRole("tab", { name: "Unshield", exact: true }).click();
  // The withdrawal names the position it pays from.
  await expect(page.locator(".shield-balance")).toHaveText(
    "Shielded: $25.00 · Aave",
  );
  await go("Swap");
  // The sale names the position it sells from.
  await expect(page.locator(".swap-balance")).toHaveText(
    /^Balance: 25(\.00)? · Aave$/,
  );
  await go("Shielded transfers");
  await expect(page.locator(".shield-max")).toHaveText("Private: $25.00");
  await go("Overview");
  expect(chain.held()).toContain("eth_getLogs");

  chain.release();
  // The sync's figures replace the saved ones in place.
  await expect(balance).toHaveText(/^\$25\.10/);
  await expect(syncBadge).toHaveCount(0);
  await expect(card).toContainText("Private balance");
  await expect(page.getByTestId("asset-USDC")).toContainText("$25.10");
  expect(await zeros()).toEqual([]);
});

test("Shield MAX redeems the free shares after yield and editing it uses token units", async ({
  page,
}) => {
  const chain = await fundedAccount(page, { aaveAprBps: 500 });
  // 25 shares are now worth 25.10 USDC. Reopening drops cached vault totals.
  chain.earn(1004_000000n);
  await page.reload();
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.10/);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Shield", exact: true })
    .click();
  await page.getByRole("tab", { name: "Unshield", exact: true }).click();
  const card = page.locator(".shield-card");
  const input = card.getByLabel("Amount", { exact: true });
  await card.getByRole("button", { name: "MAX", exact: true }).click();
  await expect(input).toHaveValue("25.1");
  await expect(card).toContainText("Full balance before fees");
  await card.getByText("Choose a wallet").click();
  await page.getByRole("button", { name: "Another address" }).click();
  await page
    .getByLabel("Wallet address", { exact: true })
    .fill("0x000000000000000000000000000000000000dEaD");
  await page.getByRole("button", { name: "Use", exact: true }).click();
  const withdraw = card.getByRole("button", { name: "Unshield", exact: true });
  const review = page.getByRole("dialog", { name: "Review unshielding" });
  await withdraw.click();
  await expect(review).toHaveCSS("background-image", "none");
  await expect(review).toHaveCSS("box-shadow", "none");
  await expect(
    review.getByRole("button", { name: "Confirm unshielding" }),
  ).toBeVisible();
  await expect(review.locator(".review-withdrawal-address")).toHaveText(
    "0x000000000000000000000000000000000000dEaD",
  );
  await expect(review.locator("strong[title$='USDC shares']")).toHaveAttribute(
    "title",
    / · 25\.0 USDC shares$/,
  );
  await review.getByRole("button", { name: "Close dialog" }).click();
  await expect(review).toHaveCount(0);
  await input.fill("10.04");
  await expect(card).toContainText("Wallet receives");
  await withdraw.click();
  await expect(review.locator(".review-amount strong")).toHaveText(
    "10.04 USDC",
  );
  await expect(review).toContainText(/Relay fee\s*0\.25 USDC/);
  // The total uses the same conservative share rounding as the estimated payout.
  await expect(review).toContainText(/Total from balance\s*10\.290002 USDC/);
  await review.getByRole("button", { name: "Close dialog" }).click();
  await input.fill("25.1");
  await withdraw.click();
  await expect(review).toContainText("Enter less or use MAX.");
  await expect(
    review.getByRole("button", { name: "Confirm unshielding" }),
  ).toHaveCount(0);
});
