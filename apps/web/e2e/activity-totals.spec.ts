import { SEAL_POOL_ABI } from "@seal-pool/sdk";
import { ZeroAddress, ZeroHash } from "ethers";
import { expect, test } from "./fixtures/test";
import { Interface, zeroPadValue, toBeHex } from "ethers";
import config from "../test-support/fork-deployment.ts";
import { serveAaveRates } from "./public-rates-fixture";
import { serveSwapQuotes } from "./swap-quote-fixture";

const EVENTS = new Interface(SEAL_POOL_ABI);
const head = 11_800_000;
const pool = config.pool;
const positions = config.walletDeployment.positions;
const usdc = positions.find((p) => p.symbol === "USDC")!;
const usdt = positions.find((p) => p.symbol === "USDT")!;
let n = 0;
const log = (block: number, fragment: string, args: unknown[]) => {
  const { data, topics } = EVENTS.encodeEventLog(fragment, args);
  n++;
  return {
    address: pool,
    topics,
    data,
    blockNumber: toBeHex(block),
    blockHash: zeroPadValue(toBeHex(block), 32),
    transactionHash: zeroPadValue(toBeHex(1000 + n), 32),
    transactionIndex: "0x0",
    logIndex: toBeHex(n),
    removed: false,
  };
};
const someone = "0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6";
const logs = [
  log(head - 150, "Deposit", [usdc.id, toBeHex(1n, 32), 0n, 99_630_000n, 1n, zeroPadValue("0x01", 32)]),
  log(head - 120, "Deposit", [usdt.id, toBeHex(1n, 32), 0n, 4_999_630_000n, 1n, zeroPadValue("0x02", 32)]),
  log(head - 100, "Transact", [ZeroHash, ZeroHash, toBeHex(1n, 32), ZeroHash, ZeroHash, 1n, ZeroHash, ZeroHash]),
  log(head - 70, "Transact", [ZeroHash, ZeroHash, toBeHex(3n, 32), ZeroHash, ZeroHash, 3n, ZeroHash, ZeroHash]),
  log(head - 60, "Payout", [usdc.id, 1n, 25_000_000n, someone, ZeroAddress, 0n]),
  log(head - 20, "Transact", [ZeroHash, ZeroHash, toBeHex(5n, 32), ZeroHash, ZeroHash, 5n, ZeroHash, ZeroHash]),
  log(head - 5, "Transact", [ZeroHash, ZeroHash, toBeHex(6n, 32), ZeroHash, ZeroHash, 6n, ZeroHash, ZeroHash]),
];

for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const)
  test(`pool activity: totals that filter, no balance toggle (${name})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.route(/\/(?:local|testnet)-config\.json(?:\?|$)/, (route) =>
      route.fulfill({ json: config }),
    );
    await page.addInitScript(() =>
      localStorage.setItem("seal:appearance", "blue"),
    );
    await page.route("**/api/market?*", (route) =>
      route.fulfill({ json: { rates: [], prices: {} } }),
    );
    await serveAaveRates(page);
    await serveSwapQuotes(page);
    const blockOf = (tag: string) =>
      tag === "latest" ? head : tag === "finalized" ? head - 64 : Number(tag);
    const answer = (call: { id: number; method: string; params: string[] }) => {
      const now = Math.floor(Date.now() / 1000);
      // Some public RPCs put the range limit in data and return only "invalid params".
      if (name === "phone" && call.method === "eth_getLogs") {
        const { fromBlock, toBlock } = call.params[0] as unknown as {
          fromBlock: string;
          toBlock: string;
        };
        if (blockOf(toBlock) - blockOf(fromBlock) + 1 > 1500)
          return {
            jsonrpc: "2.0",
            id: call.id,
            error: {
              code: -32602,
              message: "invalid params",
              data: "Block range too large: maximum 1500 blocks",
            },
          };
      }
      const result =
        call.method === "eth_chainId"
          ? toBeHex(config.chainId)
          : call.method === "eth_blockNumber"
            ? toBeHex(head)
            : call.method === "eth_getBlockByNumber"
              ? {
                  number: toBeHex(blockOf(call.params[0])),
                  hash:
                    blockOf(call.params[0]) ===
                    config.rpcPolicy.checkpoint.number
                      ? config.rpcPolicy.checkpoint.hash
                      : zeroPadValue(toBeHex(blockOf(call.params[0])), 32),
                  parentHash: zeroPadValue("0x00", 32),
                  timestamp: toBeHex(now),
                  gasLimit: "0x1c9c380",
                  gasUsed: "0x0",
                  baseFeePerGas: "0x1",
                  miner: someone,
                  extraData: "0x",
                  difficulty: "0x0",
                  nonce: "0x0000000000000000",
                  transactions: [],
                }
              : call.method === "eth_getLogs"
                ? logs.filter(log => {
                  const filter = call.params[0] as unknown as { fromBlock: string; toBlock: string };
                  const height = Number(log.blockNumber);
                  return height >= blockOf(filter.fromBlock) && height <= blockOf(filter.toBlock);
                })
                : null;
      return { jsonrpc: "2.0", id: call.id, result };
    };
    for (const rpc of [config.rpcUrl, ...config.rpcFallbacks, "**/api/*rpc*"])
      await page.route(rpc, (route) => {
        const body = route.request().postDataJSON();
        return route.fulfill({
          json: Array.isArray(body) ? body.map(answer) : answer(body),
        });
      });
    await page.route(`${config.relayerUrl}/**`, (route) =>
      route.fulfill({ status: 503, json: { error: "Offline fixture" } }),
    );
    await page.goto("/?page=status");
    const mobile = page.getByRole("navigation", { name: "Mobile navigation" });
    if (await mobile.isVisible()) {
      await mobile
        .getByRole("button", { name: "Activity", exact: true })
        .click();
    } else
      await page
        .getByRole("button", { name: "Activity", exact: true })
        .first()
        .click();
    await expect(
      page.getByRole("group", { name: "Pool activity filter" }),
    ).toBeVisible();
    await expect(page.locator(".activity-row").first()).toBeVisible({
      timeout: 20_000,
    });
    const totals = page.getByRole("group", { name: "Pool activity filter" });
    await expect(
      totals.getByRole("button", { name: /^7\s*All/ }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      totals.getByRole("button", { name: /^2\s*Deposits/ }),
    ).toBeVisible();
    await expect(
      totals.getByRole("button", { name: /^1\s*Withdrawals/ }),
    ).toBeVisible();
    await expect(page.locator(".activity-row")).toHaveCount(7);
    await totals.getByRole("button", { name: /Private actions/ }).click();
    await expect(page.locator(".activity-row")).toHaveCount(4);
    await expect(page.locator(".account-activity-panel")).not.toContainText(
      "Confirmed",
    );
    await expect(
      page.getByRole("button", { name: "Hide balance" }),
    ).toHaveCount(0);
    const panel = await page.locator(".account-activity-panel").boundingBox();
    const scope = await page
      .getByRole("group", { name: "Whose activity" })
      .boundingBox();
    // The scope toggle sits in the heading row, not below it.
    if (name === "desktop") expect(scope!.y - panel!.y).toBeLessThan(40);
  });
