import { id, toBeHex, ZeroAddress, ZeroHash } from "ethers";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import mock from "../test-support/fork-deployment";
import { openPage } from "./fixtures/account-setup";
import {
  accountCatalog,
  deferredResponse,
  emptySealPool,
  layerPoolRpc,
  rpcUrl,
  servePool,
} from "./fixtures/seal-pool";
import { expect, test } from "./fixtures/test";

const word = (n: number | string) => toBeHex(n, 32);

test("stats render the same cards throughout setup, history and pricing", async ({
  page,
}) => {
  const catalog = deferredResponse();
  const history = deferredResponse();
  const balances = deferredResponse();
  await page.route(accountCatalog, async (route) => {
    await catalog.promise;
    await route.fulfill({ json: { ...mock, rpcUrl, rpcFallbacks: [] } });
  });
  await emptySealPool(page, mock);
  layerPoolRpc(page, async ({ method, params }) => {
    if (method === "eth_getLogs") await history.promise;
    if (
      method === "eth_call" &&
      params[0].data.startsWith(id("totalShares(uint256)").slice(0, 10))
    )
      await balances.promise;
  });
  await page.goto("/stats");
  const summaries = page.locator(".stats-metrics .dashboard-total");
  const chart = page.locator(".stats-history");
  const table = page.locator(".stats-assets");
  const fees = page.getByRole("region", { name: "Protocol fees" });
  await expect(
    fees.locator(".protocol-fees-summary .dashboard-skeleton"),
  ).toHaveCount(1);
  await expect(summaries.locator(".dashboard-skeleton")).toHaveCount(3);
  await expect(chart.locator(".dashboard-bars-pending")).toBeVisible();
  await expect(table.locator(".dashboard-skeleton").first()).toBeVisible();
  const picker = page.getByRole("combobox", { name: "Volume asset" });
  await expect(picker).toBeDisabled();
  await expect(picker).toHaveCSS("appearance", "none");
  await expect(picker.locator("..").locator("svg")).toBeVisible();
  const firstCard = await summaries.first().elementHandle();
  catalog.release();
  await expect(picker).toBeEnabled();
  await expect(
    table.getByRole("row", { name: /USDC/ }).locator("td .dashboard-skeleton"),
  ).toHaveCount(4);
  await expect(summaries.locator(".dashboard-skeleton")).toHaveCount(3);
  history.release();
  await expect(summaries.last()).toHaveText("0");
  await expect(summaries.locator(".dashboard-skeleton")).toHaveCount(2);
  await expect(chart.locator(".dashboard-bars-pending")).toBeVisible();
  await picker.selectOption("USDC");
  await expect(chart.getByText("No activity in this period.")).toBeVisible();
  await expect(
    table.getByRole("row", { name: /USDC/ }).locator("td .dashboard-skeleton"),
  ).toHaveCount(1);
  balances.release();
  await expect(page.locator(".dashboard-skeleton")).toHaveCount(0);
  expect(await firstCard!.evaluate((el) => el.isConnected)).toBe(true);
  await expect(picker).toHaveValue("USDC");
});

test("pool fees use the displayed block and an unavailable rate leaves activity visible", async ({
  page,
}) => {
  const rates = new Map([
    ["feeBps()", 5],
    ["MAX_FEE_BPS()", 25],
    ["pendingFeeBps()", 10],
    ["feeAvailableAt()", 2_000_000_000],
    ["FEE_INCREASE_DELAY()", 14 * 86400],
  ]);
  const blocks = new Set<number>();
  await servePool(page, mock, undefined, ({ method, params }) => {
    if (method !== "eth_call") return;
    for (const [signature, value] of rates) {
      if (params[0].data !== id(signature).slice(0, 10)) continue;
      blocks.add(Number(params[1]));
      return word(value);
    }
  });
  await page.goto("/stats");
  const fees = page.getByRole("region", { name: "Protocol fees" });
  const current = fees.locator(".protocol-fees-summary dd").first();
  await expect(current).toHaveText("0.05% · paid by the solver");
  expect(blocks).toEqual(new Set([mock.walletDeployment.fromBlock + 1]));
  await expect(fees.getByRole("link", { name: "View pool" })).toHaveCount(0);
  await fees.getByText(/1 scheduled/).click();
  const row = fees.getByRole("row", { name: /Swap and limit-order fills/ });
  await expect(row.getByRole("cell")).toHaveText([
    "0.05%",
    "0.25%",
    /0.1% · Eligible/,
  ]);

  // A rate above the contract cap must never appear as a free trade.
  rates.set("feeBps()", 26);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(current).toHaveText("Unavailable");
  await expect(fees.getByRole("status")).toContainText(
    "Current fees could not be refreshed",
  );
  await expect(page.locator(".stats-metrics strong").last()).toHaveText("0");
  rates.set("feeBps()", 0);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(current).toHaveText("No protocol fee");
  await expect(fees.getByRole("status")).toHaveCount(0);
});

test("public stats show exact token flows, current idle and Aave balances and private actions without a wallet or relayer", async ({
  page,
}) => {
  const [idle, aave] = (["idle", "aave"] as const).map(
    (mode) =>
      mock.sealPool.positions.find(
        (p) => p.mode === mode && p.symbol === "USDC",
      )!,
  );
  let relayer = 0;
  page.on("request", (request) => {
    if (request.url().startsWith(mock.relayerUrl!)) relayer++;
  });
  await page.route(accountCatalog, (route) =>
    route.fulfill({ json: { ...mock, rpcUrl, rpcFallbacks: [] } }),
  );
  const event = (tx: string, name: string, ...fields: unknown[]) => ({
    transactionHash: id(tx),
    ...SEAL_POOL.encodeEventLog(name, fields),
  });
  const blocks = new Set<number>();
  let missing = false;
  await emptySealPool(
    page,
    mock,
    undefined,
    [
      event(
        "deposit",
        "Deposit",
        idle.id,
        word(1),
        0,
        10000001,
        10000001,
        ZeroHash,
      ),
      event(
        "deposit",
        "Deposit",
        aave.id,
        word(2),
        1,
        2000000,
        2000000000000,
        ZeroHash,
      ),
      event(
        "withdraw",
        "Transact",
        word(3),
        word(4),
        word(5),
        word(6),
        word(7),
        2,
        ZeroHash,
        ZeroHash,
      ),
      event(
        "withdraw",
        "Payout",
        idle.id,
        3500000,
        3500000,
        mock.pool,
        mock.aavePool,
        100000,
      ),
      event(
        "transfer",
        "Transact",
        word(8),
        word(9),
        word(10),
        word(11),
        word(12),
        5,
        ZeroHash,
        ZeroHash,
      ),
    ],
    ({ method, params }) => {
      if (method !== "eth_call") return;
      const data: string = params[0].data;
      const is = (signature: string) =>
        data.startsWith(id(signature).slice(0, 10));
      if (is("ADDRESSES_PROVIDER()") || is("getPriceOracle()"))
        return word(mock.aavePool);
      if (is("getAssetPrice(address)")) return word(100000000);
      if (is("totalShares(uint256)")) {
        blocks.add(Number(params[1]));
        return word(data.endsWith(idle.id.slice(2)) ? 6500001 : 0);
      }
      if (is("aTokenOf(address)"))
        return word(
          data.endsWith(idle.token.slice(2).toLowerCase())
            ? mock.aavePool
            : ZeroAddress,
        );
      if (is("balanceOf(address)")) return missing ? "0x" : word(2010002);
    },
  );
  await page.goto("/stats/");
  await expect(page.getByRole("heading", { name: "Pool stats" })).toBeVisible();
  const totals = page.locator(".stats-metrics strong");
  await expect(totals).toHaveText(["$15.50", "$8.51", "1"]);
  await expect(page.getByText(/3 pool transactions/)).toBeVisible();
  expect(blocks).toEqual(new Set([mock.walletDeployment.fromBlock + 1]));
  await expect(
    page.getByRole("row", { name: /USDC/ }).getByRole("cell"),
  ).toHaveText(["12.000001", "3.5", "15.500001", "8.510003"]);
  await expect(
    page.getByRole("row", { name: /WBTC/ }).getByRole("cell"),
  ).toHaveText(["0", "0", "0", "0"]);
  await page.getByLabel("Volume asset").selectOption("USDC");
  await page.getByRole("button", { name: "1 day", exact: true }).click();
  const date = page.getByLabel("Date (UTC)");
  const currentDay = await date.inputValue();
  await expect(
    page.getByRole("group", { name: "Volume" }).getByRole("button"),
  ).toHaveCount(1);
  await date.fill("2020-01-01");
  await expect(totals).toHaveText(["$0.00", "$8.51", "0"]);
  await expect(page.getByText("No activity in this period.")).toBeVisible();
  await date.fill(currentDay);
  await expect(totals).toHaveText(["$15.50", "$8.51", "1"]);
  await page.getByRole("button", { name: "7 days" }).click();
  const bars = page.getByRole("group", { name: "Volume" }).getByRole("button");
  await expect(bars).toHaveCount(7);
  await expect(bars.last()).toHaveAccessibleName(/ · 15\.500001 USDC$/);
  await page
    .getByRole("button", { name: "Private actions", exact: true })
    .click();
  await expect(page.getByText(/size of your anonymity set/)).toBeVisible();
  await expect(
    page
      .getByRole("group", { name: "Private actions" })
      .getByRole("button")
      .last(),
  ).toHaveAccessibleName(/ · 1 private action$/);
  await page.setViewportSize({ width: 320, height: 750 });
  await page.getByRole("button", { name: "30 days" }).click();
  await expect(totals).toHaveText(["$15.50", "$8.51", "1"]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  missing = true;
  const refreshing = deferredResponse();
  const finish = deferredResponse();
  layerPoolRpc(page, async ({ method, params }) => {
    if (
      method === "eth_call" &&
      params[0].data.startsWith(id("totalShares(uint256)").slice(0, 10))
    ) {
      refreshing.release();
      await finish.promise;
    }
  });
  await page.getByRole("button", { name: "Refresh" }).click();
  await refreshing.promise;
  await expect(totals).toHaveText(["$15.50", "$8.51", "1"]);
  await expect(page.locator(".dashboard-skeleton")).toHaveCount(0);
  finish.release();
  await expect(page.getByText(/Incomplete totals are hidden/)).toBeVisible();
  await expect(totals).toHaveText(["$15.50", "—", "1"]);
  await expect(
    page.getByRole("link", { name: "Relayer dashboard" }),
  ).toHaveAttribute("href", "/relayer");
  expect(relayer).toBe(0);
});

test("Pool links to stats, where an empty pool has zero activity", async ({
  page,
}) => {
  await servePool(page, mock, undefined, ({ method, params }) => {
    if (
      method === "eth_call" &&
      ["totalShares(uint256)", "balanceOf(address)"].some((signature) =>
        params[0].data.startsWith(id(signature).slice(0, 10)),
      )
    )
      return word(0);
  });
  await page.goto("/?page=settings");
  await openPage(page, "Pool");
  const link = page.getByRole("link", { name: "Pool stats" });
  await expect(link).toHaveAttribute("href", "/stats");
  await expect(link).toHaveAttribute("target", "_blank");
  await page.goto("/stats");
  await expect(page.locator(".stats-metrics strong")).toHaveText([
    "$0.00",
    "$0.00",
    "0",
  ]);
  await expect(page.getByText("No activity in this period.")).toBeVisible();
  await page
    .getByRole("button", { name: "How private actions are counted" })
    .focus();
  await expect(page.getByRole("tooltip")).toContainText(
    "One person can act many times",
  );
});
