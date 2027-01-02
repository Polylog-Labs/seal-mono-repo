import {
  serveOfflineRelayer,
  serveSepoliaRpc,
} from "./fixtures/sepolia-network";
import { expect, test, type Page, type Request } from "./fixtures/test";
import { navigateMobile } from "./mobile-navigation";
import ethereum from "../public/preview-config.json" with { type: "json" };
import deployed from "../test-support/sepolia-config.json" with { type: "json" };
import { accountCatalog } from "./fixtures/seal-pool";
import { accountSignup } from "./fixtures/account-setup";

const trySandbox = (page: Page) =>
  page.getByRole("button", { name: "Try sandbox mode", exact: true });

/** The header says this is the sandbox: its pill, or on a phone the network button's flask. */
const sandboxShown = (page: Page) =>
  expect(
    page
      .locator(".environment-mode-pill", { hasText: "Sandbox" })
      .or(page.locator(".network-tag .network-logo-sandbox"))
      .filter({ visible: true })
      .first(),
  ).toBeVisible();

async function selectNetwork(page: Page, name: string) {
  await page.getByRole("button", { name: /^Network:/ }).click();
  await page.getByRole("menuitemradio", { name: new RegExp(name) }).click();
}
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__documentId = crypto.randomUUID();
    (window as any).__walletCalls = [];
    Object.defineProperty(window, "ethereum", {
      value: {
        request: ({ method }: { method: string }) => {
          (window as any).__walletCalls.push(method);
          throw new Error("Network navigation must not request a wallet");
        },
      },
    });
  });
  // The account catalog, whichever file this server serves it from.
  await page.route(accountCatalog, (route) =>
    route.fulfill({ json: deployed }),
  );
  await serveOfflineRelayer(page);
  await page.route("**/api/market?kind=rates*", (route) =>
    route.fulfill({
      json: {
        rates: ethereum.tokens.map(({ symbol }) => ({
          symbol,
          apr: 0.045,
          fetchedAt: Date.now(),
        })),
      },
    }),
  );
  await page.route("https://ethereum-sepolia.publicnode.com/**", (route) =>
    route.abort(),
  );
});

test("switches Sepolia and Sandbox repeatedly without reloading or wallet requests", async ({
  page,
}) => {
  await page.goto("/");
  await expect(accountSignup(page)).toBeVisible();
  await expect(page.locator(".signup-explore button")).toHaveCount(1);
  const documentId = await page.evaluate(() => (window as any).__documentId);
  for (let pass = 0; pass < 2; pass++) {
    await trySandbox(page).click();
    await expect(page).toHaveURL(/\/sandbox\?network=ethereum$/);
    await sandboxShown(page);
    await expect(page.getByTestId("private-balance")).toContainText(
      "$31,415.92",
    );
    await page
      .getByRole("button", { name: "Network: Sandbox", exact: true })
      .click();
    const base = page.getByRole("menuitemradio", { name: /Base/ });
    if (await page.locator(".mobile-tabs").isVisible())
      await expect(base).toHaveCount(0);
    else await expect(base).toBeDisabled();
    await expect(
      page.getByRole("menuitemradio", { name: /Sepolia/ }),
    ).toContainText("Testnet · Test funds");
    await page.getByRole("menuitemradio", { name: /Sepolia/ }).click();
    await expect(page).toHaveURL(
      new RegExp(`:\\d+/\\?deployment=${deployed.deploymentId}$`),
    );
    await expect(accountSignup(page)).toBeVisible();
    await expect(
      page.locator(".network-tag .network-logo-sandbox"),
    ).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__documentId)).toBe(
      documentId,
    );
  }
  expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual([]);
  await page.reload();
  await expect(accountSignup(page)).toBeVisible();
});

test("sandbox catalog loading does not contact real relayers before account selection", async ({
  page,
}) => {
  const requests: string[] = [];
  await page.route(`${deployed.relayerUrl}/**`, (route) => {
    requests.push(route.request().url());
    return route.fulfill({
      status: 503,
      json: { error: "Service unavailable" },
    });
  });
  await page.goto("/sandbox");
  await sandboxShown(page);
  expect(requests).toEqual([]);
  await selectNetwork(page, "Sepolia");
  await expect(accountSignup(page)).toBeVisible();
  await expect.poll(() => requests.length).toBeGreaterThan(0);
});

test("real accounts load while the optional sandbox catalog is stalled or unavailable", async ({
  page,
}) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const failedRequest = page.waitForEvent("requestfailed", (request) =>
    request.url().endsWith("/preview-config.json"),
  );
  await page.route("**/preview-config.json", async (route) => {
    await pending;
    await route.abort();
  });
  try {
    await page.goto("/?page=status", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: "Network: Sepolia", exact: true }),
    ).toBeVisible();
    if (
      await page
        .getByRole("navigation", { name: "Mobile navigation" })
        .isVisible()
    )
      await navigateMobile(page, "Settings");
    else
      await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Account and backup", exact: true }),
    ).toBeVisible();
  } finally {
    release();
  }
  await failedRequest;
  await expect(
    page.getByText("Connection interrupted", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Network: Sepolia", exact: true }),
  ).toBeVisible();
});

test("browser Back and Forward restore mode without reloading", async ({
  page,
}) => {
  await page.goto("/");
  await trySandbox(page).click();
  await selectNetwork(page, "Sepolia");
  await expect(accountSignup(page)).toBeVisible();
  const documentId = await page.evaluate(() => (window as any).__documentId);
  await page.goBack();
  await sandboxShown(page);
  await expect(
    page.getByRole("button", { name: "Network: Sandbox", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect(accountSignup(page)).toBeVisible();
  await expect(page.locator(".network-tag .network-logo-sandbox")).toHaveCount(
    0,
  );
  expect(await page.evaluate(() => (window as any).__documentId)).toBe(
    documentId,
  );
});

test("Base sandbox links normalize to Ethereum and clear wallet metadata", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "seal:wallet-connection",
      JSON.stringify({
        kind: "injected",
        address: "0x1234567890abcdef1234567890abcdef12345678",
      }),
    ),
  );
  await page.goto("/sandbox?network=base");
  await expect(page).toHaveURL(/\/sandbox\?network=ethereum$/);
  await expect(
    page.getByRole("button", { name: "Network: Sandbox", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem("seal:wallet-connection")),
  ).toBeNull();
  expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual([]);
});

test("Sepolia survives reload with blocked browser storage", async ({
  page,
  baseURL,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // Exercise storage on a deterministic chain, including when the old document unloads.
  const rpcUrl = new URL("/api/sepolia-rpc", baseURL).href;
  const pendingReads = new Set<Request>();
  let lastReadFinished = 0;
  page.on("request", (request) => {
    if (request.url() === rpcUrl) pendingReads.add(request);
  });
  const finishRead = (request: Request) => {
    if (pendingReads.delete(request)) lastReadFinished = Date.now();
  };
  page.on("requestfinished", finishRead);
  page.on("requestfailed", finishRead);
  await page.route(accountCatalog, (route) =>
    route.fulfill({ json: { ...deployed, rpcUrl, rpcFallbacks: [] } }),
  );
  await serveSepoliaRpc(page);
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new Error("Blocked");
    };
    Storage.prototype.setItem = () => {
      throw new Error("Blocked");
    };
    Storage.prototype.removeItem = () => {
      throw new Error("Blocked");
    };
  });
  await page.goto("/sandbox?network=ethereum");
  await selectNetwork(page, "Sepolia");
  await expect(accountSignup(page)).toBeVisible();
  await page.goto("/?page=status");
  await expect(
    page.getByRole("button", { name: "Network: Sepolia", exact: true }),
  ).toBeVisible();
  // The account mounts before discovery finishes. Reload after its offline state is visible.
  if (
    await page
      .getByRole("navigation", { name: "Mobile navigation" })
      .isVisible()
  ) {
    await navigateMobile(page, "Settings");
  } else {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  }
  await expect(
    page
      .getByRole("region", { name: "Relayer status", exact: true })
      .getByRole("status"),
  ).toContainText("Offline");
  // WebKit cancels pending fetches when a document unloads. Reload after the
  // initial RPC reads settle so this exercise measures storage recovery.
  await expect
    .poll(
      () =>
        lastReadFinished > 0 &&
        pendingReads.size === 0 &&
        Date.now() - lastReadFinished >= 500,
    )
    .toBe(true);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Network: Sepolia", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".network-tag .network-logo-sandbox")).toHaveCount(
    0,
  );
  await expect(page.getByText("Let’s try that again.")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("keyboard navigation skips unavailable Base and switches without reload", async ({
  page,
}) => {
  await page.goto("/?page=status");
  const trigger = page.getByRole("button", {
    name: "Network: Sepolia",
    exact: true,
  });
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("menuitemradio", { name: /Sepolia/ }),
  ).toBeFocused();
  await page.keyboard.press("Home");
  await expect(
    page.getByRole("menuitemradio", { name: /Sandbox/ }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const devnet = page.getByRole("menuitemradio", { name: /Devnet fork/ });
  if (await page.locator(".mobile-tabs").isVisible()) {
    await expect(devnet).toHaveCount(0);
  } else {
    await expect(devnet).toBeFocused();
    await page.keyboard.press("ArrowDown");
  }
  await expect(
    page.getByRole("menuitemradio", { name: /Sepolia/ }),
  ).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await sandboxShown(page);
});

for (const width of [1440, 390]) {
  test(`sandbox balances survive slow and failed rates, then recover at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() =>
      localStorage.setItem("seal:appearance", "blue"),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failed = true;
    await page.route("**/api/market?kind=rates*", async (route) => {
      await gate;
      if (failed) return route.fulfill({ status: 503 });
      return route.fallback();
    });
    await page.goto("/sandbox?network=ethereum");
    const card = page.locator(".balance-card");
    await expect(page.getByTestId("private-balance")).toContainText(
      "$31,415.92",
    );
    await expect(card).toContainText("3.14%");
    await expect(card).not.toContainText("Balance not synced");
    await expect(card.locator(".yield-disclosure a")).toHaveCount(0);
    // The Overview lists assets as table rows.
    const rows = page
      .getByRole("region", { name: "Asset balances" })
      .locator("tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(page.getByTestId("asset-WBTC")).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath(`overview-loading-${width}.png`),
      fullPage: true,
    });
    release();
    // A phone's Overview has no rates notice; its rates retry by themselves.
    const notice = width > 760;
    if (notice)
      await expect(
        page.getByRole("button", { name: "Retry rates" }),
      ).toBeEnabled();
    await expect(page.getByTestId("private-balance")).toContainText(
      "$31,415.92",
    );
    await expect(card).toContainText("3.14%");
    failed = false;
    if (notice) await page.getByRole("button", { name: "Retry rates" }).click();
    else
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
    await expect(card).toContainText("4.60%");
    await expect(card).not.toContainText("Example rate");
    // The table's APY column (asset, balance, APY, yield, actions).
    await expect(
      page.getByTestId("asset-USDC").getByRole("cell").nth(2),
    ).toHaveText("4.60%");

    // Simulate an existing sandbox account holding every supported asset.
    await page.evaluate(() => {
      const key = Object.keys(localStorage).find((key) =>
        key.startsWith("seal:demo-account:v3:"),
      )!;
      const snapshot = JSON.parse(localStorage.getItem(key)!);
      for (const symbol of Object.keys(snapshot.account.balances))
        snapshot.account.balances[symbol] = "1000000";
      localStorage.setItem(key, JSON.stringify(snapshot));
    });
    await page.reload();
    await expect(rows).toHaveCount(10);
    // The Overview's table sizes to its rows: every asset is on the page,
    // none hidden behind an inner scroll.
    const assets = page.getByRole("region", { name: "Asset balances" });
    expect(
      await assets.evaluate(
        (element) => element.scrollHeight <= element.clientHeight + 1,
      ),
    ).toBe(true);
    await page.getByTestId("asset-XAUT").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("asset-XAUT")).toBeInViewport();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath(`overview-assets-scroll-${width}.png`),
      fullPage: true,
    });
  });
}
