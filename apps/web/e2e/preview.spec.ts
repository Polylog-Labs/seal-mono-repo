import { openAssetAction } from "./fixtures/account-setup";
import { navigateMobile } from "./mobile-navigation";
import { openReviewPanel } from "./modal-review";
import previewConfig from "../public/preview-config.json" with { type: "json" };
import { serveSwapQuotes } from "./swap-quote-fixture";
import { servePublicGas } from "./public-gas-fixture";
import { test, expect, type Page } from "./fixtures/test";
import {
  serveOfflineRelayer,
  serveSepoliaRpc,
} from "./fixtures/sepolia-network";

// The single-threaded helpers prepare the witness before worker proving.
const proofHelpers = "**/prover/*/pkg/seal_wasm_bg.wasm";

async function rates(page: Page, failed = false) {
  await page.route("**/api/market?kind=rates", async (route) => {
    expect(route.request().method()).toBe("GET");
    if (failed) return route.fulfill({ status: 503, body: "Unavailable" });
    await route.fulfill({
      json: {
        rates: previewConfig.tokens.map(({ symbol }) => ({
          symbol,
          apr: symbol === "wstETH" ? 0 : 0.045,
          fetchedAt: Date.now(),
        })),
      },
    });
  });
}
async function nav(page: Page, name: string) {
  await expect(page.locator(".app-shell")).toBeVisible();
  const mobile = await page
    .getByRole("navigation", { name: "Mobile navigation" })
    .isVisible();
  if (mobile) return navigateMobile(page, name);
  const target = page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name, exact: true });
  if (await target.isVisible()) return target.click();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page
    .getByRole("navigation", { name: "More pages" })
    .getByRole("button", { name, exact: true })
    .click();
}
function assetAction(page: Page, name: string) {
  return page
    .getByTestId("asset-USDC")
    .getByRole("button", { name: `${name} USDC`, exact: true });
}
async function action(
  page: Page,
  name: "Swap" | "Receive" | "Unshield" | "Shield" | "Send privately",
) {
  if (name === "Swap") return nav(page, "Swap");
  if (name === "Receive") {
    await nav(page, "Shielded transfers");
    await page.getByRole("tab", { name: "Receive", exact: true }).click();
    return page
      .getByRole("button", { name: "Open a transfer", exact: true })
      .click();
  }
  await nav(page, "Overview");
  await openAssetAction(
    page,
    "USDC",
    name === "Send privately" ? "Send" : name,
  );
}
/** Phone asset details open the Transfers page. Desktop rows open a send dialog. */
async function fillSend(page: Page, amount: string) {
  const entry = page.getByLabel("You send", { exact: true });
  const transfer = page.locator("#transfer-amount");
  await entry.or(transfer).fill(amount);
  if (await transfer.isVisible()) {
    await page
      .getByRole("region", { name: "Address book" })
      .getByRole("button", { name: /^Alex \(demo\)/ })
      .first()
      .click();
  } else {
    await page
      .getByRole("group", { name: "Contacts" })
      .getByRole("button", { name: "Alex (demo)", exact: true })
      .click();
  }
}

/** A phone transfer takes over the screen. Check the saved balance during proof generation. */
async function savedUSDC(page: Page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) =>
      key.startsWith("seal:demo-account:"),
    )!;
    return JSON.parse(localStorage.getItem(key)!).account.balances
      .USDC as string;
  });
}

async function overview(page: Page) {
  if (await page.locator(".asset-page").isVisible()) {
    await page.getByRole("button", { name: "Back", exact: true }).click();
  } else {
    await nav(page, "Overview");
  }
}

async function close(page: Page) {
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^(Back|Close dialog)$/ })
    .click();
}
const actionNoun = {
  deposit: "shielding",
  withdraw: "unshielding",
  send: "transfer",
  swap: "swap",
} as const;

async function transaction(
  page: Page,
  kind: "deposit" | "send" | "withdraw",
  amount: string,
) {
  const button = (
    { deposit: "Shield", send: "Send", withdraw: "Unshield" } as const
  )[kind];
  await openAssetAction(page, "USDC", button);
  if (kind === "send") await fillSend(page, amount);
  else
    await page
      .getByLabel(kind === "deposit" ? "You shield" : "You unshield", {
        exact: true,
      })
      .fill(amount);
  // A sponsored deposit pays the intent service's fee from the amount, as on Sepolia
  // (sandbox-payments.spec.ts); from the wallet the whole amount arrives.
  if (kind === "deposit")
    await page
      .getByRole("group", { name: "Submit with" })
      .getByRole("radio", { name: /Wallet/ })
      .check();
  await openReviewPanel(page);
  await page
    .getByRole("button", {
      name: "Review " + actionNoun[kind],
      exact: true,
    })
    .click();
  await page
    .getByRole("button", {
      name: "Confirm demo " + actionNoun[kind],
      exact: true,
    })
    .click();
  {
    await expect(page.getByLabel("Estimated network costs")).toContainText(
      "ETH",
    );
    await expect(
      page.getByRole("button", { name: "Simulate submission", exact: true }),
    ).toBeVisible({ timeout: 180_000 });
    await expect(page.getByLabel("Estimated network costs")).toContainText(
      "ETH",
    );
    await page
      .getByRole("button", { name: "Simulate submission", exact: true })
      .click({ timeout: 180_000 });
  }
  await expect(
    page.getByRole("dialog").getByRole("heading", {
      name:
        kind === "deposit"
          ? "Demo deposit complete"
          : kind === "send"
            ? "Demo transfer sent"
            : "Demo withdrawal complete",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Back to account" }).click();
  await overview(page);
}
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "ethereum", {
      value: {
        request: () => {
          throw new Error("Preview requested a wallet");
        },
      },
    });
  });
  // Opting into the fixture's price feed must not send a real ticker request.
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await rates(page);
  await serveOfflineRelayer(page);
  await serveSepoliaRpc(page);
  await servePublicGas(page);
  await serveSwapQuotes(page);
});
test("action dialogs share a stable shell and deposit shows illustrative gas recovery", async ({
  page,
}, info) => {
  await page.emulateMedia({
    reducedMotion: "reduce",
    colorScheme: info.project.name === "desktop" ? "dark" : "light",
  });
  await page.goto("/sandbox");
  let width: number | undefined;
  for (const name of [
    "Shield",
    "Swap",
    "Send privately",
    "Unshield",
    "Receive",
  ] as const) {
    await action(page, name);
    if (name === "Send privately" && info.project.name !== "desktop") {
      await fillSend(page, "10");
      await page
        .getByRole("button", { name: "Review transfer", exact: true })
        .click();
    }
    if (name === "Swap") {
      await page.getByLabel("Swap amount", { exact: true }).fill("10");
      await page
        .getByRole("button", { name: "Review swap", exact: true })
        .click();
    }
    const dialog = page.getByRole("dialog");
    const bounds = (await dialog.boundingBox())!;
    if (name === "Shield" || name === "Unshield") {
      if (width) expect(bounds.width).toBe(width);
      width = bounds.width;
    }
    expect(bounds.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    // Action content may scroll vertically; shell width and the close control stay accessible.
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    await expect(
      dialog.getByRole("button", { name: /^(Back|Close dialog)$/ }),
    ).toBeInViewport();
    if (name === "Shield") {
      await page.getByLabel("You shield", { exact: true }).fill("1000");
      await expect(dialog.getByTestId("swap-fee-recovery")).toContainText(
        "Yield could cover gas and fees in ~",
      );
      await expect(dialog.getByLabel("Estimated network costs")).toContainText(
        "Planning estimate",
      );
    }
    if (name === "Shield" || name === "Swap") {
      await page.screenshot({
        path: info.outputPath(`${name.toLowerCase()}-modal.png`),
      });
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await close(page);
  }
});

test("every Ethereum sandbox pool asset can be swapped for every other asset", async ({
  page,
}) => {
  for (const [network, tokens] of [
    [
      "ethereum",
      // The sandbox lists ETH beside the configured tokens.
      ["ETH", ...previewConfig.tokens.map(({ symbol }) => symbol)],
    ],
  ] as const) {
    await page.goto(`/sandbox?network=${network}`);
    await action(page, "Swap");
    for (const source of tokens) {
      await page
        .getByRole("button", { name: "Swap from", exact: true })
        .click();
      await page
        .getByRole("option", { name: new RegExp(`^${source}`) })
        .click();
      await page.getByRole("button", { name: "Swap to", exact: true }).click();
      const options = page.getByRole("option");
      await expect(options).toHaveCount(tokens.length - 1);
      for (const target of tokens.filter((token) => token !== source))
        await expect(
          page.getByRole("option", { name: new RegExp(`^${target}`) }),
        ).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await page.getByRole("button", { name: "Swap from", exact: true }).click();
    await page.getByRole("option", { name: /^USDC\b/ }).click();
    await page.getByLabel("Swap amount", { exact: true }).fill("1");
    await page
      .getByRole("button", { name: "Review swap", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toContainText("SEAL swap fee · 0%");
    await close(page);
  }
});

for (const network of ["ethereum"]) {
  test(`sandbox proof actions keep their network cost disclosure while proving on ${network}`, async ({
    page,
  }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Block preparation before the page can warm up the prover.
    await page.route(proofHelpers, async (route) => {
      await gate;
      await route.abort();
    });
    await page.goto(`/sandbox?network=${network}`);
    const dialog = page.getByRole("dialog");
    const costs = page.getByLabel("Estimated network costs");
    try {
      for (const kind of [
        "send",
        "withdraw",
        "swap",
        "receive",
        "claim",
        "reclaim",
      ] as const) {
        if (kind === "claim" || kind === "reclaim") {
          await nav(page, "Shielded transfers");
          if (kind === "reclaim")
            await page.getByRole("button", { name: "Simulate 7 days" }).click();
          await page
            .getByRole("button", {
              name: kind === "claim" ? "Claim" : "Reclaim",
              exact: true,
            })
            .click();
        } else {
          await nav(page, "Overview");
          await action(
            page,
            kind === "send"
              ? "Send privately"
              : kind === "withdraw"
                ? "Unshield"
                : kind === "swap"
                  ? "Swap"
                  : "Receive",
          );
          if (kind === "receive") {
            await dialog
              .getByRole("button", { name: "Open transfer", exact: true })
              .click();
          } else {
            if (kind === "send") await fillSend(page, "10");
            else
              await page
                .getByLabel(
                  kind === "withdraw" ? "You unshield" : "Swap amount",
                  { exact: true },
                )
                .fill("10");
            await openReviewPanel(page);
            await page
              .getByRole("button", {
                name: "Review " + actionNoun[kind],
                exact: true,
              })
              .click();
          }
        }
        const feeLine = costs.locator("dd").last();
        if (kind === "swap") {
          // The hash-based catalog has no swap budget. Don't imply the
          // live gas price is missing, or project recovery from an unknown fee.
          await expect(feeLine).toHaveText("Unavailable for this action");
          await expect(costs.getByTestId("swap-fee-recovery")).toHaveCount(0);
        } else {
          await expect(feeLine).toContainText(/[\d.]+ ETH/);
        }
        const fee = (await feeLine.textContent())!;
        await dialog
          .getByRole("button", {
            name:
              kind === "claim" || kind === "reclaim"
                ? `Generate ${kind} proof`
                : kind === "receive"
                  ? "Claim demo transfer"
                  : `Confirm demo ${actionNoun[kind]}`,
            exact: true,
          })
          .click();
        await expect(dialog).toContainText("Stay on this page");
        await expect(
          dialog.getByRole("region", { name: "Demo proof generation" }),
        ).toBeVisible();
        await expect(
          dialog.getByRole("button", { name: "Cancel proof", exact: true }),
        ).toBeVisible();
        await expect(feeLine).toHaveText(fee);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await dialog
          .getByRole("button", { name: "Cancel proof", exact: true })
          .click();
        if (await dialog.isVisible()) await close(page);
      }
    } finally {
      release();
    }
  });
}

test("unavailable gas is explicit before and during claim proof generation", async ({
  page,
}) => {
  await page.route("**/api/market?kind=gas*", (route) =>
    route.fulfill({ status: 503, body: "Unavailable" }),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(proofHelpers, async (route) => {
    await gate;
    await route.abort();
  });
  try {
    await page.goto("/sandbox#notes");
    await page.getByRole("button", { name: "Claim", exact: true }).click();
    const costs = page.getByLabel("Estimated network costs");
    await expect(costs).toContainText("Gas price unavailable");
    await page
      .getByRole("button", { name: "Generate claim proof", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toContainText("Stay on this page");
    await expect(costs).toContainText("Gas price unavailable");
    await expect(costs).not.toContainText("0 ETH");
    await close(page);
  } finally {
    release();
  }
});

test("claim proof progress keeps the transfer list stable and dismissing an unsubmitted proof leaves funds unchanged", async ({
  page,
}, info) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(proofHelpers, async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto("/sandbox#notes");
  await expect(
    page
      .getByRole("region", { name: "Your transfers" })
      .getByRole("listitem")
      .first(),
  ).toBeVisible();
  const sizes = () =>
    page
      .getByRole("region", { name: "Your transfers" })
      .getByRole("listitem")
      .evaluateAll((cards) =>
        cards.map((card) => ({
          width: card.getBoundingClientRect().width,
          height: card.getBoundingClientRect().height,
        })),
      );
  const before = await sizes();
  // The phone dock replaces the page. Check the live rows while exposed,
  // and check their geometry again after closing the panel on every device.
  const checkBehindPanel = async () => {
    if (
      await page.getByRole("region", { name: "Your transfers" }).isVisible()
    ) {
      expect(await sizes()).toEqual(before);
    }
  };
  await page.getByRole("button", { name: "Claim", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Claim private assets" }),
  ).toBeVisible();
  const costs = dialog.getByLabel("Estimated network costs");
  await expect(costs).toContainText("ETH");
  const generate = dialog.getByRole("button", {
    name: "Generate claim proof",
    exact: true,
  });
  const review = (await costs.boundingBox())!;
  const action = (await generate.boundingBox())!;
  const gap = action.y - (review.y + review.height);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(48);
  await generate.click();
  await expect(page.getByRole("dialog")).toContainText("Stay on this page");
  await expect(page.getByLabel("Estimated network costs")).toContainText("ETH");
  await expect(
    dialog.getByRole("region", { name: "Demo proof generation" }),
  ).toBeVisible();
  await checkBehindPanel();
  await page.screenshot({ path: info.outputPath("claim-proof.png") });
  await close(page);
  release();
  await page.unroute(proofHelpers);
  expect(await sizes()).toEqual(before);
  await expect(
    page.getByRole("button", { name: "Claim", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Claim", exact: true }).click();
  await page
    .getByRole("button", { name: "Generate claim proof", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText(
    "Proof ready · Not submitted",
    { timeout: 180_000 },
  );
  const methods = dialog.getByRole("group", { name: "Submit with" });
  await expect(
    methods.getByRole("radio", { name: /ZK Intent Service/ }),
  ).toBeChecked();
  await expect(
    methods.getByRole("radio", { name: /ZK Intent Service/ }),
  ).toBeDisabled();
  await expect(methods.getByRole("radio", { name: /Wallet/ })).toBeDisabled();
  await expect(page.getByLabel("Estimated network costs")).toContainText("ETH");
  await checkBehindPanel();
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Your transfers" })
      .getByRole("listitem")
      .first(),
  ).toContainText("Claimed");
  // Settlement removes this transfer’s action buttons. Other rows stay put.
  const after = await sizes();
  expect(after.map((card) => card.width)).toEqual(
    before.map((card) => card.width),
  );
  expect(after.slice(1)).toEqual(before.slice(1));
});
test("complete demo journey conserves account and pool balances without a wallet", async ({
  page,
}) => {
  test.setTimeout(600_000);
  await page.clock.setFixedTime(new Date());
  const balance = page.getByTestId("private-balance");
  const checkBalance = async (amount: string) => {
    // The live figure pauses while the asset controls have scrolled it out of view.
    await balance.scrollIntoViewIfNeeded();
    await expect(balance).toContainText(amount);
  };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/sandbox");
  await expect(
    page.getByTestId("asset-USDC").getByText("4.60%", { exact: true }),
  ).toBeVisible();
  await checkBalance("$31,415.92");
  await transaction(page, "deposit", "100");
  await checkBalance("$31,515.92");
  await transaction(page, "send", "40");
  await checkBalance("$31,475.92");
  await action(page, "Receive");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Open transfer", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Claim demo transfer", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(page.locator(".demo-success")).toBeVisible();
  await page.getByRole("button", { name: "Back to account" }).click();
  // Receive returns to Transfers, where the incoming payment now shows as claimed.
  await expect(
    page
      .getByRole("region", { name: "Your transfers" })
      .getByRole("listitem")
      .filter({ hasText: "$125.00" }),
  ).toContainText("Claimed");
  await nav(page, "Overview");
  await checkBalance("$31,600.92");
  await nav(page, "Pool");
  await expect(
    page.locator(".account-pool-table > div").filter({ hasText: "USDC" }),
  ).toContainText("$3,200,100.00");
  await nav(page, "Shielded transfers");
  const sent = page
    .getByRole("region", { name: "Your transfers" })
    .getByRole("listitem")
    .filter({ hasText: "$40.00" });
  await expect(
    sent.getByRole("button", { name: "Reclaim", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Simulate 7 days" }).click();
  await sent.getByRole("button", { name: "Reclaim", exact: true }).click();
  await expect(page.getByLabel("Estimated network costs")).toContainText("ETH");
  await page
    .getByRole("button", { name: "Generate reclaim proof", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(sent).toContainText("Reclaimed");
  await nav(page, "Overview");
  await transaction(page, "withdraw", "100");
  await checkBalance("$31,540.92");
  await nav(page, "Pool");
  await expect(
    page.locator(".account-pool-table > div").filter({ hasText: "USDC" }),
  ).toContainText("$3,200,000.00");
  await nav(page, "Activity");
  await page.getByRole("button", { name: "Withdrawals", exact: true }).click();
  await expect(page.locator(".activity-row")).toHaveCount(1);
  await expect(page.locator(".activity-row")).toContainText("−$100.00");
  expect(errors).toEqual([]);
});
test("payment requests open a prefilled sender preview from Receive", async ({
  page,
  context,
}) => {
  await page.goto("/sandbox");
  await action(page, "Receive");
  await page
    .getByRole("button", { name: "Request payment", exact: true })
    .click();
  await page.getByRole("button", { name: "Choose asset", exact: true }).click();
  await page.getByRole("option", { name: /^USDT\b/ }).click();
  await page.getByLabel("Amount to request", { exact: true }).fill("12.34");
  await openReviewPanel(page);
  await page.getByRole("button", { name: "Create demo payment link" }).click();
  const link = await page
    .getByLabel("Demo payment link", { exact: true })
    .inputValue();
  expect(link).toContain("#demo-request=");
  const sender = await context.newPage();
  await rates(sender);
  await servePublicGas(sender);
  await sender.goto(link);
  await expect(sender.getByRole("dialog")).toBeVisible();
  await expect(sender.getByLabel("You send", { exact: true })).toHaveValue(
    "12.34",
  );
  await expect(sender.getByLabel("Recipient", { exact: true })).toHaveValue(
    /^SEAL_[A-Za-z]+$/,
  );
  await expect(
    sender
      .getByRole("group", { name: "Contacts" })
      .getByRole("button", { name: "Alex (demo)", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    sender.getByRole("button", { name: "Choose asset", exact: true }),
  ).toContainText("USDT");
  await openReviewPanel(sender);
  await sender
    .getByRole("button", { name: "Review transfer", exact: true })
    .click();
  await sender
    .getByRole("button", { name: "Confirm demo transfer", exact: true })
    .click();
  await sender
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(sender.locator(".demo-success")).toContainText(
    "Demo transfer sent",
  );
  await sender.close();
});
test("file upload, paste and invalid inputs cannot create or replay funds", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date());
  await page.goto("/sandbox");
  await action(page, "Receive");
  await page
    .getByLabel("Or paste a demo transfer")
    .fill('{"format":"real-transfer"}');
  await page.getByRole("button", { name: "Review demo transfer" }).click();
  await expect(page.getByRole("alert")).toContainText("demo transfers only");
  const demo = {
    format: "seal-demo-transfer",
    version: 1,
    id: "welcome",
    token: "USDC",
    amount: "125000000",
  };
  await page.locator("input[type=file]").setInputFiles({
    name: "seal-demo-tx.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(demo)),
  });
  await page
    .getByRole("button", { name: "Claim demo transfer", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(page.locator(".demo-success")).toBeVisible();
  await page.getByRole("button", { name: "Back to account" }).click();
  await action(page, "Receive");
  await page.getByLabel("Or paste a demo transfer").fill(JSON.stringify(demo));
  await page.getByRole("button", { name: "Review demo transfer" }).click();
  await expect(page.getByRole("alert")).toContainText("already been claimed");
  await close(page);
  await action(page, "Unshield");
  await page.getByLabel("You unshield", { exact: true }).fill("999999");
  await openReviewPanel(page);
  await page
    .getByRole("button", { name: "Review unshielding", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("available demo balance");
  await close(page);
  await overview(page);
  await expect(page.getByTestId("private-balance")).toContainText("$31,540.92");
});
test("all pages fit narrow screens; system theme and visibility controls work", async ({
  page,
}, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto("/sandbox");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "blue");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of ["Overview", "Shielded transfers", "Activity", "Pool"]) {
      await nav(page, name);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${name} at ${width}px`,
      ).toBe(true);
    }
  }
  await page.goto("/sandbox#growth");
  await expect(page.locator(".topbar h1")).toHaveText("Overview");
  await expect(assetAction(page, "Shield")).toBeVisible();
  await expect(assetAction(page, "Send")).toBeVisible();
  const growth = page.getByRole("button", {
    name: "Projected balance",
    exact: true,
  });
  await page.getByRole("button", { name: "Hide balance", exact: true }).click();
  await growth.click();
  const projection = page.getByRole("region", {
    name: "Projected balance",
    exact: true,
  });
  await expect(projection.locator("dt")).toHaveText([
    "Example contributions",
    "Projected growth",
    "Current annual yield",
  ]);
  await expect(page.locator(".projection-value")).toContainText("••••");
  await close(page);
  await page.getByRole("button", { name: "Show balance", exact: true }).click();
  await growth.click();
  await expect(page.locator(".projection-value")).not.toContainText("••••");
  const contributions = projection.locator("dd.growth-stat-value").first();
  const initialContributions = Number(
    (await contributions.innerText()).replace(/[^0-9.]/g, ""),
  );
  await projection.getByRole("button", { name: "$100", exact: true }).click();
  await expect
    .poll(async () =>
      Number((await contributions.innerText()).replace(/[^0-9.]/g, "")),
    )
    .toBeCloseTo(initialContributions + 600, 2);
  await expect(
    page.getByLabel("Monthly contribution", { exact: true }),
  ).toHaveValue("100");
  await page.screenshot({
    path: info.outputPath("growth-desktop.png"),
    fullPage: true,
  });
  await close(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await nav(page, "Settings");
  await page.getByRole("button", { name: "Preview animation" }).click();
  await expect(page.locator(".seal-avatar.is-playing")).toHaveCount(0);
  await page.getByRole("button", { name: "Dark mode", exact: true }).click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "blue");
  for (const name of ["Overview", "Shielded transfers", "Activity", "Pool"]) {
    await nav(page, name);
    await page.screenshot({
      path: info.outputPath(`${name.replaceAll(" ", "-")}-mobile.png`),
      fullPage: true,
    });
  }
});
/** Start empty or Reset demo, from the sandbox's Settings. */
async function resetSandbox(page: Page, empty = false) {
  await nav(page, "Settings");
  await page
    .getByRole("button", { name: empty ? "Start empty" : "Reset", exact: true })
    .click();
  await nav(page, "Overview");
}

test("empty accounts, unavailable rates, retry and config failure have useful recovery", async ({
  page,
}) => {
  await page.unroute("**/api/market?kind=rates");
  await rates(page, true);
  await page.goto("/sandbox");
  const retry = page.getByRole("button", { name: "Retry rates" });
  const phone = page.viewportSize()!.width <= 760;
  if (phone)
    await expect(page.locator(".balance-card")).toContainText(
      "using an example yield",
    );
  else await expect(retry).toBeEnabled();
  await expect(
    page.getByTestId("asset-USDC").getByText("3.14%", { exact: true }),
  ).toBeVisible();
  await page.unroute("**/api/market?kind=rates");
  await rates(page);
  if (phone) {
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
  } else await retry.click();
  await expect(
    page.getByTestId("asset-USDC").getByText("4.60%", { exact: true }),
  ).toBeVisible();
  const balanceCard = page.locator(".balance-card");
  const account = balanceCard.locator(".card-top");
  await expect(
    account.getByRole("heading", { name: "Demo account" }),
  ).toBeVisible();
  await expect(account).toContainText("3 assets · Sandbox");
  await resetSandbox(page, true);
  await expect(page.getByTestId("private-balance")).toContainText("$0.00");
  await expect(account).toContainText("0 assets · Sandbox");
  await expect(page.getByTestId("private-balance")).toHaveAccessibleName(
    "Your example balance $0.00",
  );
  if (phone)
    await expect(balanceCard.locator(".balance-summary")).toHaveCount(0);
  await expect(balanceCard).toContainText("Demo funds only.");
  await expect(balanceCard).not.toContainText("Earnings while away");
  await nav(page, "Shielded transfers");
  await expect(
    page
      .getByRole("region", { name: "Your transfers" })
      .getByText(/Transfers you send or receive appear here/),
  ).toBeVisible();
  await nav(page, "Overview");
  await resetSandbox(page);
  await expect(account).toContainText("3 assets · Sandbox");
  await expect(balanceCard).toContainText("earning an illustrative yield");
  await nav(page, "Shielded transfers");
  await expect(
    page.getByRole("region", { name: "Your transfers" }).getByRole("listitem"),
  ).toHaveCount(2);
  await page.route("**/preview-config.json", (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("network settings");
  await page.unroute("**/preview-config.json");
  await page.getByRole("button", { name: "Try again" }).click();
  await nav(page, "Overview");
  // The header says this is the sandbox: its pill, or on a phone the network button's flask.
  await expect(
    page
      .locator(".environment-mode-pill", { hasText: "Sandbox" })
      .or(page.locator(".network-tag .network-logo-sandbox"))
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
});
test("dialogs retain input focus and restore the trigger; preview omits wallet/proof chunks", async ({
  page,
}, info) => {
  const scripts = new Set<string>();
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.add(request.url());
  });
  await page.goto("/sandbox");
  const phone = page.viewportSize()!.width <= 760;
  const trigger = phone
    ? page.getByTestId("asset-USDC").getByRole("button", { name: /^USDC/ })
    : assetAction(page, "Shield");
  await trigger.focus();
  await page.keyboard.press("Enter");
  if (phone) {
    const detail = page.locator(".asset-page");
    await detail
      .getByRole("button", { name: "Shield", exact: true })
      .press("Enter");
  }
  await expect(page.getByRole("dialog")).toHaveAttribute("aria-modal", "false");
  await expect(page.getByRole("dialog")).toHaveJSProperty("inert", false);
  const input = page.getByLabel("You shield", { exact: true });
  await input.fill("123.45");
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  if (phone) {
    await expect(
      page
        .locator(".asset-page")
        .getByRole("button", { name: "Shield", exact: true }),
    ).toBeFocused();
    await page.getByRole("button", { name: "Back", exact: true }).click();
  }
  await expect(trigger).toBeFocused();
  await expect(page.locator(".app-shell")).toHaveJSProperty("inert", false);
  const names = [...scripts].map((url) => url.split("/").pop());
  expect(
    names.some(
      (name) =>
        /^App-/.test(name || "") ||
        /walletconnect|snark|poseidon|^SwapForm-|^SwapDialog-|^ProofBenchmarks-|^benchmark-proofs-|^proof-benchmark-fixtures-/i.test(
          name || "",
        ),
    ),
  ).toBe(false);
  await info.attach("preview-scripts.json", {
    body: JSON.stringify(names, null, 2),
    contentType: "application/json",
  });
});
test("storage restrictions preserve appearance controls and real payment links fail closed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new DOMException("Storage disabled", "SecurityError");
    };
    Storage.prototype.setItem = () => {
      throw new DOMException("Storage disabled", "SecurityError");
    };
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/sandbox#request=not-a-demo-payment");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "blue");
  await expect(page.getByRole("alert")).toContainText(
    "demo cannot send real funds",
  );
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.goto("/sandbox?network=ethereum#demo-request=invalid");
  await expect(page.getByRole("alert")).toContainText(
    "demo payment link is invalid",
  );
});

test("sandbox uses the favicon logo, matching theme colors and continuously earning demo balance", async ({
  page,
}, info) => {
  await page.clock.install();
  await page.goto("/sandbox");
  const logo = page.locator(".brand .seal-still");
  await expect(logo).toHaveAttribute("src", "/seal-brand-small.webp");
  expect(await page.locator('link[rel="icon"]').getAttribute("href")).toBe(
    "/seal-icon.png",
  );
  const balance = page.getByTestId("private-balance");
  await expect(
    page.getByTestId("asset-USDC").getByText("4.60%", { exact: true }),
  ).toBeVisible();
  const phone = page.viewportSize()!.width <= 760;
  // Wait until the opening sync finishes before sampling a live estimate.
  await expect(balance).toBeInViewport();
  await expect(balance).toHaveText(/^\$31,415\.92\d{6}$/);
  // Give the visibility observer and the live figure a frame after each clock jump.
  const expectGrowth = async () => {
    const first = await balance.innerText();
    await expect
      .poll(
        async () => {
          await page.clock.runFor(250);
          return balance.innerText();
        },
        { timeout: 5000 },
      )
      .not.toBe(first);
  };
  await expectGrowth();
  if (phone) {
    // The starting amount is $31,415.926535. Growth is visible well before
    // six minutes at the fixture rate adds about $0.016.
    await expect(balance).toHaveText(/^\$31,415\.92\d{6}$/);
    await page.clock.fastForward(360_000);
    await page.clock.runFor(1200);
    await expect(balance).toHaveText(/^\$31,415\.94\d{6}$/);
  } else {
    await page.clock.fastForward(60000);
    await expectGrowth();
  }
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.clock.runFor(250);
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme",
      colorScheme === "dark" ? "blue" : "light",
    );
    // No demo banner: the header's pill (a flask on a phone) says this is the sandbox.
    await expect(page.locator(".demo-banner")).toHaveCount(0);
    await expect(
      page
        .locator(".environment-mode-pill", { hasText: "Sandbox" })
        .or(page.locator(".network-tag .network-logo-sandbox"))
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`sandbox-${colorScheme}.png`),
      fullPage: true,
    });
  }
});

test("sandbox and disconnected settings offer real on-demand proof benchmarks", async ({
  page,
}) => {
  test.setTimeout(400_000);
  // The disconnected fixture must not depend on a deployed relayer being online.
  await page.route("**/relay/info", (route) =>
    route.fulfill({ status: 503, body: "Offline fixture" }),
  );
  // A fresh account opens on the welcome screen. Settings also has a direct route.
  for (const path of ["/sandbox", "/?page=settings"]) {
    await page.goto(path);
    if (path === "/sandbox") await nav(page, "Settings");
    await page
      .locator(".advanced-settings > summary")
      .filter({ hasText: /^\s*Advanced\s*$/ })
      .click();
    const panel = page.getByRole("region", { name: "Browser proof benchmark" });
    await expect(panel).toBeVisible();
    await panel.getByLabel("Benchmark input notes").selectOption("1");
    await panel.getByLabel("Benchmark action").selectOption("Withdraw");
    await panel.getByRole("button", { name: "Run proof benchmark" }).click();
    await expect(
      panel.getByText("All 1 proofs verified.", { exact: true }),
    ).toBeVisible({ timeout: 180_000 });
    const download = page.waitForEvent("download");
    await panel
      .getByRole("button", { name: "Download proofs & timings" })
      .click();
    const { readFile } = await import("node:fs/promises");
    const report = JSON.parse(
      await readFile((await (await download).path())!, "utf8"),
    );
    expect(report.results).toHaveLength(1);
    expect(report.results[0].proof.method).toBe("transact");
    expect(report.results[0].proof.proof).toMatch(/^0x[0-9a-f]+$/i);
    expect(report.results[0].circuitCapacity).toBe(2);
    expect(report.results[0].computeMilliseconds).toBeGreaterThan(0);
    expect(report.results[0].setupMilliseconds).toBeGreaterThanOrEqual(0);
    expect(report.results[0].computeMilliseconds).toBeLessThanOrEqual(
      report.results[0].milliseconds,
    );
    expect(report.results[0].milliseconds).toBeGreaterThan(0);
  }
});

test("failed and cancelled demo proofs keep funds unchanged and a retry applies once", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date());
  await page.route(proofHelpers, (route) => route.fulfill({ status: 503 }));
  await page.goto("/sandbox");
  await action(page, "Send privately");
  const before = await savedUSDC(page);
  await fillSend(page, "40");
  await openReviewPanel(page);
  await page
    .getByRole("button", { name: "Review transfer", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Confirm demo transfer", exact: true })
    .click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "demo balance is unchanged",
  );
  expect(await savedUSDC(page)).toBe(before);
  await page.unroute(proofHelpers);
  await page
    .getByRole("button", { name: "Confirm demo transfer", exact: true })
    .click();
  await expect(page.getByRole("dialog").getByRole("progressbar")).toBeVisible();
  await page.getByRole("button", { name: "Cancel proof", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Confirm demo transfer", exact: true }),
  ).toBeVisible();
  expect(await savedUSDC(page)).toBe(before);
  await page
    .getByRole("button", { name: "Confirm demo transfer", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText(
    "Proof ready · Not submitted",
    { timeout: 180_000 },
  );
  expect(await savedUSDC(page)).toBe(before);
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(page.locator(".demo-success")).toContainText(
    "Private proof ready",
  );
  await page.getByRole("button", { name: "Back to account" }).click();
  await overview(page);
  await expect(page.getByTestId("asset-USDC")).toContainText("$23,789.12");
  await nav(page, "Activity");
  await expect(
    page.locator(".activity-row").filter({ hasText: "−$40.00" }),
  ).toHaveCount(1);
});

for (const destination of ["overview", "pool"]) {
  test(`${destination} shows saved funds and an example APY while reference rates load`, async ({
    page,
  }) => {
    await page.unroute("**/api/market?kind=rates");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/market?kind=rates", async (route) => {
      await gate;
      await route.fulfill({
        json: {
          rates: previewConfig.tokens.map(({ symbol }) => ({
            symbol,
            apr: symbol === "wstETH" ? 0 : 0.045,
            fetchedAt: Date.now(),
          })),
        },
      });
    });
    await page.clock.install();
    await page.goto(`/sandbox#${destination}`);
    const id = destination === "pool" ? "pool-balance" : "private-balance";
    const card = page.locator(".balance-card");
    await expect(page.getByTestId(`${id}-skeleton`)).toHaveCount(0);
    await expect(page.getByTestId(id)).toBeVisible();
    await expect(card).toContainText("3.14%");
    await expect(card).not.toContainText("$0.00");
    await expect(card).not.toContainText("0.00%");
    await expect(card.locator(".balance-skeleton-stat")).toHaveCount(0);
    release();
    await expect(page.getByTestId(id)).toBeVisible();
    await expect(card).toHaveAttribute("aria-busy", "false");
    await expect(card.locator(".balance-skeleton-stat")).toHaveCount(0);
    // The pool also holds a zero-rate reserve, so its weighted yield is lower.
    await expect(card).toContainText(
      destination === "pool" ? "4.56%" : "4.60%",
    );
    const first = await page.getByTestId(id).innerText();
    await page.clock.fastForward(360_000);
    await page.clock.runFor(1200);
    await expect.poll(() => page.getByTestId(id).innerText()).not.toBe(first);
  });
}

test("network selection excludes unavailable Base on phones and preserves Ethereum assets", async ({
  page,
}) => {
  await page.route("**/api/market?kind=rates&chainId=8453", (route) =>
    route.fulfill({
      json: {
        rates: ["USDC", "WETH", "wstETH"].map((symbol) => ({
          symbol,
          apr: symbol === "wstETH" ? 0 : 0.02,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
  await page.goto("/sandbox");
  await page.getByRole("button", { name: /Network:/ }).click();
  await expect(
    page.getByRole("menuitemradio", { name: /Arbitrum/ }),
  ).toHaveCount(0);
  const base = page.getByRole("menuitemradio", { name: /Base/ });
  if (await page.locator(".mobile-tabs").isVisible())
    await expect(base).toHaveCount(0);
  else await expect(base).toBeDisabled();
  await page.getByRole("menuitemradio", { name: /Sandbox/ }).click();
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
  await expect(
    page.getByTestId("asset-USDC").getByText("4.60%", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("asset-USDT")).toBeVisible();
  await nav(page, "Swap");
  const destination = page.getByRole("button", {
    name: "Swap to",
    exact: true,
  });
  await destination.click();
  await page.getByRole("option", { name: /^USDT\b/ }).click();
  await expect(destination).toHaveText("USDT");
  await nav(page, "Overview");
  await page.reload();
  await expect(
    page.getByRole("button", { name: /Network: Sandbox/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Network:/ }).click();
  await page.getByRole("menuitemradio", { name: /Sandbox/ }).click();
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
  await expect(page.getByTestId("asset-USDT")).toBeVisible();
});

test("sandbox swaps verify a real proof, debit the fee once, and keep outputs private", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date());
  await page.goto("/sandbox");
  await action(page, "Swap");
  await page.getByRole("button", { name: "Swap to", exact: true }).click();
  await page.getByRole("option", { name: /^WETH/ }).click();
  await page.getByLabel("Swap amount", { exact: true }).fill("3500");
  await page.getByRole("button", { name: "Review swap", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("SEAL swap fee · 0%");
  await expect(page.getByRole("dialog")).toContainText("3,500 USDC");
  await expect(page.getByLabel("Estimated network costs")).toContainText("ETH");
  await page
    .getByRole("button", { name: "Confirm demo swap", exact: true })
    .click();
  await expect(
    page.getByRole("progressbar", {
      name: /Estimated proof progress|Proof in progress|Circuit download progress/,
    }),
  ).toBeVisible();
  await expect(page.getByLabel("Estimated network costs")).toContainText("ETH");
  await expect(
    page.getByRole("button", { name: "Simulate submission", exact: true }),
  ).toBeVisible({ timeout: 180_000 });
  await expect(page.getByLabel("Estimated network costs")).toContainText("ETH");
  await page
    .getByRole("button", { name: "Simulate submission", exact: true })
    .click({ timeout: 180_000 });
  await expect(
    page.getByRole("heading", { name: "Demo swap complete" }),
  ).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Demo swap complete" }),
  ).toContainText("Private proof verified");
  await page.getByRole("button", { name: "Back to account" }).click();
  await nav(page, "Overview");
  await expect(page.getByTestId("asset-USDC")).toContainText("$20,329.12");
  await expect(page.getByTestId("asset-WETH")).toContainText("0.997001 WETH");
  await nav(page, "Activity");
  await page.getByRole("button", { name: "Swaps", exact: true }).click();
  await expect(page.locator(".activity-row")).toHaveCount(1);
});

test("market quotes can exceed the balance but spending and private quotes cannot", async ({
  page,
}) => {
  await page.clock.install();
  const quoter = previewConfig.marketSwap.quoter.toLowerCase();
  let requests = 0;
  page.on("request", (request) => {
    if (
      request.url().startsWith(previewConfig.rpcUrl) &&
      request.postData()?.toLowerCase().includes(quoter)
    )
      requests++;
  });
  await page.goto("/sandbox#swap");
  const ticket = page.locator(".swap-page-ticket");
  const amount = ticket.getByLabel("Swap amount", { exact: true });
  const output = ticket.getByLabel("Estimated swap output");
  const review = ticket.getByRole("button", { name: "Review swap" });
  const refresh = ticket.getByRole("button", { name: "Refresh quote" });
  await expect(ticket).toContainText("23,829.126");
  await amount.fill("10000000000000000000000");
  await expect(review).toBeDisabled();
  await expect(refresh).toBeDisabled();
  await page.clock.fastForward(1000);
  await expect(output).toHaveText("—");
  expect(requests).toBe(0);
  await amount.fill("50000");
  await expect(amount).toHaveAccessibleDescription(
    "Amount exceeds the available balance.",
  );
  await expect(review).toBeDisabled();
  await expect(refresh).toBeEnabled();
  await expect(output).toHaveText(/[1-9]/);
  await expect(ticket).toContainText("1 USDT =");
  const first = requests;
  expect(first).toBeGreaterThan(0);
  await refresh.click();
  await expect.poll(() => requests).toBeGreaterThan(first);
  await expect(review).toBeDisabled();
  await ticket.getByRole("button", { name: "MAX" }).click();
  await expect(amount).toHaveValue("23829.126535");
  await expect(review).toBeEnabled();
  await expect(ticket).toContainText("1 USDT =");
  expect(requests).toBeGreaterThan(0);
  await amount.fill("23829.126536");
  await expect(ticket.getByRole("alert")).toContainText(
    "exceeds the available balance",
  );
  await expect(output).toHaveText(/[1-9]/);
  await expect(ticket).toContainText("1 USDT =");
  await expect(review).toBeDisabled();
  await ticket.getByRole("button", { name: "Limit", exact: true }).click();
  await expect(
    ticket.getByRole("button", { name: "Review limit order" }),
  ).toBeDisabled();
  await ticket.getByRole("button", { name: "Private quotes" }).click();
  await expect(
    ticket.getByRole("button", { name: "Get best quote" }),
  ).toBeDisabled();
  await amount.fill("100");
  await expect(ticket.getByRole("alert")).toHaveCount(0);
  await ticket.getByRole("button", { name: "Get best quote" }).click();
  await expect(
    ticket.getByRole("button", { name: "Review quote" }),
  ).toBeEnabled();
});

test("swap cards reverse assets, retain fees, and fit both themes without overflowing the ticket", async ({
  page,
}, info) => {
  await page.goto("/sandbox");
  await action(page, "Swap");
  const ticket = page.locator(".swap-page-ticket");
  await page.getByRole("button", { name: "Swap to", exact: true }).click();
  await page.getByRole("option", { name: /^WETH/ }).click();
  await page.getByRole("button", { name: "MAX", exact: true }).click();
  await expect(page.getByLabel("Swap amount", { exact: true })).toHaveValue(
    "23829.126535",
  );
  await expect(
    ticket.getByRole("button", { name: "Review swap" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Reverse swap direction" }).click();
  await expect(page.getByLabel("Swap from", { exact: true })).toHaveText(
    "WETH",
  );
  await expect(page.getByLabel("Swap to", { exact: true })).toHaveText("USDC");
  await expect(page.getByLabel("Swap amount", { exact: true })).toHaveValue("");
  await page.getByLabel("Swap amount", { exact: true }).fill("1");
  await expect(ticket.getByRole("alert")).toHaveText(
    "Amount exceeds the available balance.",
  );
  await expect(ticket.getByLabel("Estimated swap output")).toHaveText("—");
  await expect(
    page.getByRole("button", { name: "Review swap", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Reverse swap direction" }).click();
  await page.getByLabel("Swap amount", { exact: true }).fill("3500");
  for (const theme of ["blue", "light"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await ticket.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      ).toBe(true);
      expect(
        await page
          .getByLabel("Swap amount", { exact: true })
          .evaluate((element) =>
            parseFloat(getComputedStyle(element).fontSize),
          ),
      ).toBeGreaterThanOrEqual(27);
      await expect(page.getByLabel("Estimated swap output")).toHaveText(
        "0.997001",
      );
      await page.screenshot({
        path: info.outputPath(`swap-${theme}-${width}.png`),
      });
    }
  }
});

test("proof phases preserve elapsed time and hold at 97%; cancellation never completes the bar", async ({
  page,
}) => {
  await page.clock.install();
  // This device's last transfer proof took 20 s, on however many threads it proves.
  await page.addInitScript(() =>
    localStorage.setItem(
      "seal:proof-timings",
      JSON.stringify(
        Object.fromEntries(
          [1, 2, 3, 4, 5, 6, 7, 8].map((threads) => [
            `transact:${threads}`,
            20000,
          ]),
        ),
      ),
    ),
  );
  // This test stalls the worker; no generated proving artifacts are needed.
  // A plain Vite build does not install the published deployment catalog.
  await page.route("**/testnet-config.json", (route) =>
    route.fulfill({
      path: new URL("../test-support/sepolia-config.json", import.meta.url)
        .pathname,
      contentType: "application/json",
    }),
  );
  let finishPreparation!: () => void;
  const preparation = new Promise<void>((resolve) => {
    finishPreparation = resolve;
  });
  // Preparing the example's inputs waits for the prover's helpers on the page.
  await page.route(proofHelpers, async (route) => {
    await preparation;
    await route.continue();
  });
  // A worker that loads at once and then proves forever.
  await page.route("**/prover/*/stark-prover.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      // A worker of a cross-origin isolated page needs the page's embedder policy.
      headers: { "cross-origin-embedder-policy": "require-corp" },
      body: `self.onmessage = ({ data }) => {
        const report = { threads: data.threads ?? 1, build: "pkg" };
        if (data.type === "load") {
          self.postMessage({ phase: "loading", ...report });
          self.postMessage({ phase: "ready", ...report });
        } else {
          self.demoExpiry = data.witness.expiry;
          self.postMessage({ phase: "proving", ...report });
        }
      };`,
    }),
  );
  await page.goto("/sandbox");
  await nav(page, "Settings");
  await expect(
    page.getByRole("radio", { name: "30 minutes", exact: true }),
  ).toBeChecked();
  // A plain text field now: the native number input's platform styling broke its box.
  const timeout = page.getByRole("textbox", {
    name: "Custom intent expiration (minutes)",
  });
  await timeout.fill("75");
  await expect(
    page.getByRole("radio", { name: "30 minutes", exact: true }),
  ).not.toBeChecked();
  await nav(page, "Overview");
  await openAssetAction(page, "USDC", "Send");
  const before = await savedUSDC(page);
  await fillSend(page, "40");
  await openReviewPanel(page);
  await page
    .getByRole("button", { name: "Review transfer", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Confirm demo transfer", exact: true })
    .click();
  const started = await page.evaluate(() => Math.floor(Date.now() / 1000));
  const bar = page.getByRole("progressbar", {
    name: "Estimated proof progress",
  });
  await expect(bar).toBeVisible();
  const label = page.locator(".proof-loading .proof-progress-label > span");
  const timing = page.locator(".proof-loading .proof-progress-timing");
  // Preparing says so, and moves within the bar's first share without ever filling it.
  await expect(label).toHaveText("Preparing proof…");
  await page.clock.fastForward(32500);
  await expect
    .poll(async () => Number(await bar.getAttribute("aria-valuenow")))
    .toBeGreaterThan(0);
  expect(Number(await bar.getAttribute("aria-valuenow"))).toBeLessThan(5);
  finishPreparation();
  // Total elapsed time retains preparation; the proving estimate starts when
  // the worker enters that phase, paced by this device's last proof.
  await expect(label).toHaveText("Generating proof");
  // Check the expiry actually supplied to the prover. A 75-minute lifetime
  // rounds down to a 15-minute boundary, and includes preparation time.
  const expiries = await Promise.all(
    page
      .workers()
      .filter((worker) => worker.url().endsWith("/stark-prover.js"))
      .map((worker) =>
        worker.evaluate(
          () => (self as typeof self & { demoExpiry?: number }).demoExpiry,
        ),
      ),
  );
  const expiry = expiries.find((value) => value !== undefined)!;
  expect(expiry % 900).toBe(0);
  expect(expiry - started).toBeGreaterThanOrEqual(60 * 60 - 1);
  expect(expiry - started).toBeLessThanOrEqual(75 * 60);
  await expect(timing).toContainText(/Elapsed: 3[2-9]\./);
  // One indicator: the bar, with the time under it; no spinner and status box above it.
  await expect(page.locator(".proof-status")).toHaveCount(0);
  await expect(page.getByRole("dialog").locator(".spin")).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("progressbar")).toHaveCount(
    1,
  );
  await expect(
    page.getByText("Progress is estimated; device speed varies."),
  ).toHaveCount(0);
  expect(Number(await bar.getAttribute("aria-valuenow"))).toBeLessThan(7);
  // No tips while proving: the bar and its caption alone.
  await expect(
    page.getByRole("complementary", { name: "While you wait" }),
  ).toHaveCount(0);
  await expect(page.getByText(/Did you know/)).toHaveCount(0);
  // 80% of proving's share at the expected 20 s, then slower, holding at 97% (before the
  // worker's own proving timeout).
  await page.clock.runFor(9000);
  await page.clock.fastForward(11000);
  await expect
    .poll(async () => Number(await bar.getAttribute("aria-valuenow")))
    .toBeGreaterThanOrEqual(80);
  const progress = Number(await bar.getAttribute("aria-valuenow"));
  expect(progress).toBeGreaterThanOrEqual(80);
  expect(progress).toBeLessThan(92);
  await page.clock.fastForward(35000);
  await expect(bar).toHaveAttribute("aria-valuenow", "97");
  await page.getByRole("button", { name: "Cancel proof", exact: true }).click();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  expect(await savedUSDC(page)).toBe(before);
});

test("sandbox earnings use a timestamp across reloads and account changes survive", async ({
  page,
}) => {
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
  await transaction(page, "deposit", "100");
  const saved = await page.evaluate(() => {
    const key = Object.keys(localStorage).find(
      (key) =>
        key.startsWith("seal:preview-accrual:v1:") && key.endsWith(":account"),
    )!;
    const value = JSON.parse(localStorage.getItem(key)!);
    value.fetchedAt -= 86400000;
    localStorage.setItem(key, JSON.stringify(value));
    return { key, value };
  });
  await page.reload();
  const expected = saved.value.value * Math.exp(saved.value.apr / 365);
  // The phone displays only the two leading decimals. The desktop
  // site keeps the extra digits.
  await expect
    .poll(async () =>
      Number(
        (await page.getByTestId("private-balance").innerText()).replace(
          /[^0-9.]/g,
          "",
        ),
      ),
    )
    .toBeCloseTo(
      page.viewportSize()!.width <= 760
        ? Math.floor(expected * 100) / 100
        : expected,
      2,
    );
  await expect(page.getByTestId("asset-USDC")).toContainText("$23,929.12");
  const anchoredAt = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!).fetchedAt,
    saved.key,
  );
  await page.waitForTimeout(4500);
  expect(
    await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)!).fetchedAt,
      saved.key,
    ),
  ).toBe(anchoredAt);
  await nav(page, "Activity");
  await expect(page.locator(".activity-row").first()).toContainText("100.00");
});

test("sandbox balances synchronize across tabs and old Base links resolve to the current sandbox", async ({
  page,
  context,
}) => {
  await page.goto("/sandbox");
  await expect(page.getByTestId("private-balance")).toBeVisible();
  const other = await context.newPage();
  await rates(other);
  await servePublicGas(other);
  await other.goto("/sandbox");
  await expect(other.getByTestId("asset-USDC")).toContainText("$23,829.12");
  await transaction(page, "deposit", "100");
  await expect(other.getByTestId("asset-USDC")).toContainText("$23,929.12");
  await other.goto("/sandbox?network=base");
  await expect(other.getByTestId("asset-USDC")).toContainText("$23,929.12");
  await other.goto("/sandbox?network=ethereum");
  await expect(other.getByTestId("asset-USDC")).toContainText("$23,929.12");
  await other.close();
});
