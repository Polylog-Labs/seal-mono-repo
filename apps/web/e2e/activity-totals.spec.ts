import { SEAL_POOL_ABI } from "@seal-pool/sdk";
import { INTENT_ADAPTER } from "@seal-pool/sdk/stark";
import { layerPoolRpc, servePool } from "./fixtures/seal-pool";
import { openPage } from "./fixtures/account-setup";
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

test("older private actions cross a sparse history and resume at the failed range", async ({
  page,
}) => {
  const tip = config.sealPool.deploymentBlock + 420_000;
  const block = tip - 315_760;
  const adapter = config.sealPool.intentAdapter!;
  const tx = toBeHex(700, 32);
  const cm = toBeHex(701, 32);
  const proof = (height: number, i: number) =>
    log(height, "Transact", [
      toBeHex(800 + i, 32),
      ZeroHash,
      toBeHex(900 + i, 32),
      ZeroHash,
      ZeroHash,
      i,
      ZeroHash,
      ZeroHash,
    ]);
  const events = [
    ...Array.from({ length: 32 }, (_, i) => proof(tip - i, i)),
    ...[
      proof(block, 33),
      log(block, "Payout", [usdc.id, 1n, 4_000_000n, adapter, ZeroAddress, 0n]),
      log(block, "Deposit", [usdt.id, cm, 34, 3_990_000n, 1n, ZeroHash]),
    ].map((event) => ({ ...event, transactionHash: tx })),
  ];
  const fill = {
    ...events.at(-1)!,
    ...INTENT_ADAPTER.encodeEventLog("IntentFilled", [
      toBeHex(702, 32),
      ZeroAddress,
      usdc.id,
      usdt.id,
      4_000_000n,
      3_990_000n,
      0n,
      1n,
      cm,
    ]),
    address: adapter,
    logIndex: toBeHex(n + 1),
  };
  await servePool(page, config);
  let refuse = true;
  const reads: number[] = [];
  const adapterReads: unknown[] = [];
  layerPoolRpc(page, ({ method, params, id }) => {
    const reply = (result: unknown) => ({ id, jsonrpc: "2.0", result });
    if (method === "eth_blockNumber") return reply(toBeHex(tip));
    if (method === "eth_getBlockByNumber" && params[0] === "latest")
      return reply({
        number: toBeHex(tip),
        hash: toBeHex(tip, 32),
        parentHash: toBeHex(tip - 1, 32),
        timestamp: toBeHex(Math.floor(Date.now() / 1000)),
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        gasLimit: "0x1c9c380",
        gasUsed: "0x0",
        miner: ZeroAddress,
        extraData: "0x",
        transactions: [],
        baseFeePerGas: "0x1",
      });
    if (method !== "eth_getLogs") return;
    const filter = params[0];
    if (filter.address.toLowerCase() === adapter.toLowerCase()) {
      adapterReads.push(filter);
      return reply([fill]);
    }
    if (filter.address.toLowerCase() !== pool.toLowerCase()) return;
    const through = Number(filter.toBlock);
    reads.push(through);
    if (refuse && through <= tip - 100_000)
      return {
        id,
        jsonrpc: "2.0",
        error: { code: -32602, message: "history temporarily unavailable" },
      };
    return reply(
      events.filter(
        (event) =>
          Number(event.blockNumber) >= Number(filter.fromBlock) &&
          Number(event.blockNumber) <= through,
      ),
    );
  });
  await page.goto("/?page=status");
  await openPage(page, "Activity");
  const panel = page.locator(".account-activity-panel");
  const rows = panel.locator(".activity-row");
  await expect(rows).toHaveCount(32);
  await panel.getByRole("button", { name: /Private actions/ }).click();
  await panel.getByRole("button", { name: "Show older activity" }).click();
  await expect(panel.getByText(/Couldn’t load more activity/)).toBeVisible();
  await expect(rows).toHaveCount(32);
  const failed = reads.at(-1);
  const count = reads.length;
  refuse = false;
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(panel.getByText("Since the pool opened")).toBeVisible();
  await expect(
    panel.getByText("You’ve reached the start of the pool’s history."),
  ).toBeVisible();
  expect(reads[count]).toBe(failed);
  await expect(rows).toHaveCount(33);
  await expect(rows.first()).toContainText("Hidden");
  await expect(rows.last()).toContainText("Swap");
  await expect(rows.last()).toContainText("4 USDC");
  await expect(rows.last()).toContainText("3.99 USDT");
  await expect(rows.last()).not.toHaveAttribute("aria-expanded");
  expect(adapterReads).toEqual([
    {
      address: adapter.toLowerCase(),
      fromBlock: toBeHex(block),
      toBlock: toBeHex(block),
      topics: [INTENT_ADAPTER.getEvent("IntentFilled")!.topicHash],
    },
  ]);
  await expect(
    panel.getByRole("button", { name: /Show older activity|Try again/ }),
  ).toHaveCount(0);
});
