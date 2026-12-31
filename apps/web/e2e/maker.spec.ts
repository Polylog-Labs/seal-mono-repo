import { getAddress, id, ZeroHash, toBeHex } from "ethers";
import { rootSeed, rootKey, ROOT_LABELS } from "@seal-pool/sdk";
import {
  SEAL_POOL,
  createRootPhrase,
  emptyPositionWalletState,
} from "@seal-pool/sdk/stark";
import { importVaultKey, sealAccountFile } from "../src/account-file";
import { encodeAccountDocument } from "../src/account-document";
import mock from "../test-support/fork-deployment";
import {
  accountCatalog,
  deferredResponse,
  emptySealPool,
  rpcUrl,
  servePool,
} from "./fixtures/seal-pool";
import { expect, test, type Page } from "./fixtures/test";

const executor = toBeHex(0x1234abcd, 20);
const solver = toBeHex(0xabcd1234, 20);
const health = {
  ok: true,
  chainId: mock.chainId,
  pool: mock.pool,
  executor: { address: executor, balanceEth: "0.25" },
  solver: { address: solver, balanceEth: "0.012", contract: toBeHex(123, 20) },
  maker: {
    state: "quoting",
    openQuotes: 3,
    inventory: { USDC: "SHOULD_NOT_BE_DISPLAYED" },
  },
};
const healthUrl = mock.relayerUrl + "/relay/health";

test("maker keeps the cards mounted while the network and executor load", async ({
  page,
}) => {
  const catalog = deferredResponse();
  const status = deferredResponse();
  await page.route(accountCatalog, async (route) => {
    await catalog.promise;
    await route.fulfill({ json: { ...mock, rpcUrl, rpcFallbacks: [] } });
  });
  await emptySealPool(page, mock);
  await page.route(healthUrl, async (route) => {
    await status.promise;
    await route.fulfill({ json: health });
  });
  await page.goto("/relayer");
  const fees = page.locator(".maker-fees");
  const host = page.locator(".maker-health");
  const select = page.getByRole("button", { name: "Change relayer" });
  await expect(host.locator("dd .dashboard-skeleton")).toHaveCount(4);
  await expect(fees.locator(".dashboard-bars-pending")).toBeVisible();
  await expect(select).toBeDisabled();
  const title = await page
    .getByRole("heading", { name: "Relayer dashboard" })
    .elementHandle();
  await expect(
    page.getByRole("button", { name: "Import maker account" }),
  ).toBeDisabled();
  catalog.release();
  await expect(select).toBeEnabled();
  await expect(page.getByText(/^Block /)).toBeVisible();
  await expect(fees.locator(".dashboard-bars-pending")).toBeVisible();
  await expect(
    page.getByText(/Select a relayer|No fees recorded|No relayer selected/),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Import fee notes" }),
  ).toBeDisabled();
  status.release();
  await expect(
    fees.getByText("No fees recorded for this executor."),
  ).toBeVisible();
  await expect(page.locator(".dashboard-skeleton")).toHaveCount(0);
  expect(await title!.evaluate((el) => el.isConnected)).toBe(true);
  await expect(host.getByText("Relayer / Executor")).toBeVisible();
  await expect(host.getByText("Solver", { exact: true })).toBeVisible();
  await expect(host.getByText("Gas balance 0.012 ETH")).toBeVisible();
  await page.evaluate(() => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async writeText(value: string) {
          copied = value;
        },
        async readText() {
          return copied;
        },
      },
    });
  });
  for (const wallet of [executor, solver]) {
    const full = getAddress(wallet);
    const button = host.getByRole("button").filter({ hasText: full });
    await expect(button).toHaveAccessibleName("Copy address");
    await expect(button).toBeVisible();
    await button.click();
    await expect(button).toHaveAccessibleName("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      full,
    );
    await expect(
      host.getByRole("link", { name: new RegExp(full) }),
    ).toHaveAttribute("href", "https://sepolia.etherscan.io/address/" + full);
  }
});
const upload = (text: string) => ({
  name: "export.json",
  mimeType: "application/json",
  buffer: Buffer.from(text),
});

function watch(page: Page) {
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url() + (r.postData() ?? "")));
  return async (...values: string[]) => {
    const disk = JSON.stringify(
      await page.context().storageState({ indexedDB: true }),
    );
    const session = await page.evaluate(() => JSON.stringify(sessionStorage));
    for (const value of values) {
      expect(requests.some((text) => text.includes(value))).toBe(false);
      expect(disk.includes(value) || session.includes(value)).toBe(false);
    }
  };
}

test("public fees, local fee export, executor switch and offline history on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 820 });
  const position = mock.sealPool.positions.find(
    (p) => p.mode === "idle" && p.symbol === "USDC",
  )!.id;
  const row = { position, shares: "1500000", blind: [1, 2, 3, 4, 5, 6, 7] };
  const feePublicKey = toBeHex(101, 32);
  const file = {
    chainId: mock.chainId,
    pool: mock.pool,
    executor,
    feePublicKey,
    exportedAt: Date.now(),
    notes: [row],
  };
  // Pinned prover: noteCommitment(position, row.shares, precommitment(feePublicKey, row.blind)).
  const cm =
    "0x0120e0f5488023b040dc9c1f193e1ba5302b9464054207583e5c897c252deecd";
  const transactionHash = id("relay transaction");
  await page.route(accountCatalog, (route) =>
    route.fulfill({ json: { ...mock, rpcUrl, rpcFallbacks: [] } }),
  );
  await emptySealPool(page, mock, undefined, [
    {
      transactionHash,
      ...SEAL_POOL.encodeEventLog("Transact", [
        toBeHex(1, 32),
        toBeHex(2, 32),
        toBeHex(3, 32),
        toBeHex(4, 32),
        cm,
        0,
        ZeroHash,
        ZeroHash,
      ]),
    },
    {
      transactionHash,
      ...SEAL_POOL.encodeEventLog("Payout", [
        position,
        10000000,
        10000000,
        mock.pool,
        executor,
        2250000,
      ]),
    },
  ]);
  let reads = 0;
  await page.route(healthUrl, (route) => {
    reads++;
    return route.fulfill({ json: health });
  });
  const privateOnly = watch(page);
  await page.goto("/maker/");
  await expect(page.getByText("Online", { exact: true })).toBeVisible();
  await expect(page.getByText("Quoting", { exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(
    "SHOULD_NOT_BE_DISPLAYED",
  );
  await expect(page.getByText("2.25 USDC", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "1 day", exact: true }).click();
  await expect(page.locator(".dashboard-bars button")).toHaveCount(1);
  await page.getByLabel("Date (UTC)").fill("2020-01-01");
  await expect(page.getByText("No fees in this period.")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "30 days" }).click();
  const bars = page
    .getByRole("group", { name: "Fees earned in UTC" })
    .getByRole("button");
  await expect(bars).toHaveCount(30);
  await bars.last().press("ArrowLeft");
  await expect(bars.nth(28)).toHaveAttribute("aria-pressed", "true");
  await expect(bars.nth(28)).toHaveAccessibleName(/ · 0 USDC$/);
  await page.getByRole("button", { name: "All time" }).click();
  await page.getByRole("button", { name: "Import fee notes" }).click();
  const dialog = page.getByRole("dialog");
  const read = async (value: object) => {
    await dialog
      .getByLabel("Fee export")
      .setInputFiles(upload(JSON.stringify(value)));
    await dialog.getByRole("button", { name: "Import fee notes" }).click();
  };
  await read({ ...file, executor: toBeHex(42, 20) });
  await expect(dialog.getByRole("alert")).toContainText("another executor");
  await read(file);
  await expect(page.getByText("3.75 USDC", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Private fee notes 1.5", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(
    page.getByRole("button", { name: "Update fee notes" }),
  ).toBeEnabled();
  await expect(page.getByText("3.75 USDC", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  const before = reads;
  await page.getByRole("button", { name: "Change relayer" }).click();
  const input = dialog.getByLabel("Relayer URL or executor address");
  const choose = dialog.getByRole("button", { name: "View relayer" });
  await input.fill("https://example.test/a-path");
  await choose.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await input.fill(executor);
  await choose.click();
  await expect(page.getByText("Executor only")).toBeVisible();
  await expect(page.locator(".maker-address")).toHaveCount(1);
  await expect(page.locator(".maker-health")).not.toContainText(
    getAddress(solver),
  );
  await expect(page.getByText("2.25 USDC", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Clear private data" }),
  ).toHaveCount(0);
  expect(reads).toBe(before);
  await privateOnly(feePublicKey, row.blind.join(","), JSON.stringify(file));
});

test("a maker export stays in this tab and locks even without a live relayer", async ({
  page,
}) => {
  const words = createRootPhrase();
  const key = await importVaultKey(rootKey(rootSeed(words), ROOT_LABELS.vault));
  const exportFor = (pool: string) =>
    sealAccountFile(
      key,
      encodeAccountDocument({
        stack: "hash-based",
        exportedAt: Date.now(),
        pools: [
          {
            chainId: String(mock.chainId),
            pool,
            state: emptyPositionWalletState(BigInt(mock.chainId), pool),
          },
        ],
      }),
    );
  const file = await exportFor(mock.pool.toLowerCase());
  await page.addInitScript(() =>
    localStorage.setItem("seal:auto-lock-minutes", "5"),
  );
  await page.clock.install();
  await servePool(page, mock);
  const privateOnly = watch(page);
  await page.goto("/relayer");
  await expect(page.getByText("Health unavailable")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Import fee notes" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Import maker account" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Type the words instead" }).click();
  const read = async (text: string, phrase: string) => {
    await dialog.getByLabel("SEAL account file").setInputFiles(upload(text));
    await dialog.getByLabel("Your 24 recovery words, in order").fill(phrase);
    await dialog.getByRole("button", { name: "Import maker account" }).click();
  };
  await read(file, createRootPhrase());
  await expect(dialog.getByRole("alert")).toContainText(
    "Check the SEAL export",
  );
  await read(await exportFor(toBeHex(567, 20)), words);
  await expect(dialog.getByRole("alert")).toContainText(
    "different network or pool",
  );
  await read(file, words);
  await expect(
    page.getByText("No unspent notes in this account."),
  ).toBeVisible();
  await expect(page.getByText(/No settled maker fills/)).toBeVisible();
  await page.clock.fastForward(301_000);
  await expect(
    page.getByRole("button", { name: "Import maker account" }),
  ).toBeVisible();
  await expect(page.getByText(/No settled maker fills/)).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Import maker account" }),
  ).toBeVisible();
  await privateOnly(
    words,
    encodeURIComponent(words),
    JSON.parse(file).ciphertext,
  );
});
