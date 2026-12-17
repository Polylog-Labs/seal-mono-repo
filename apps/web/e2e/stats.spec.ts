import { id, toBeHex, ZeroAddress, ZeroHash } from "ethers";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import mock from "../test-support/fork-deployment";
import { openPage } from "./fixtures/account-setup";
import {
  accountCatalog,
  emptySealPool,
  rpcUrl,
  servePool,
} from "./fixtures/seal-pool";
import { expect, test } from "./fixtures/test";

const word = (n: number | string) => toBeHex(n, 32);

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
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText(/Incomplete totals are hidden/)).toBeVisible();
  await expect(totals).toHaveText(["$15.50", "—", "1"]);
  await expect(
    page.getByRole("link", { name: "Relayer dashboard" }),
  ).toHaveAttribute("href", "/maker");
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
