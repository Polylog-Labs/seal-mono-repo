import type { Page } from "@playwright/test";
import {
  AbiCoder,
  Interface,
  ZeroAddress,
  id,
  toBeHex,
  toQuantity,
} from "ethers";
import { SEAL_POOL_ABI } from "@seal-pool/sdk";
import {
  layerPoolRpc,
  registrationLogs,
  type PoolConfig,
  type RpcRequest,
} from "./seal-pool";

const coder = AbiCoder.defaultAbiCoder();
/** The page's time, which a test's installed clock may have moved on: the head is always fresh. */
async function pageNow(page: Page) {
  try {
    return await page.evaluate(() => Date.now());
  } catch {
    // The page is navigating: it reads the head again once it has loaded.
    return Date.now();
  }
}
const selector = (signature: string) => id(signature).slice(0, 10);
const events = new Interface(SEAL_POOL_ABI);

/**
 * `emptySealPool` with one note in it: `commitment` is the tree's first leaf (given several,
 * they are its first leaves, in one append). An idle position's share is one token unit, as
 * the pool's `previewRedeem` gives it; each Aave position holds 1,000 tokens (in 6 decimals) for
 * 1,000 shares (in 12) through its aToken, so 25 shares are worth 25 tokens, at a supply rate of
 * zero unless `aaveAprBps` sets one.
 * Install it after `installPool`; every other call falls through to the empty pool. `hold` keeps
 * the sync's log read and the vaults' totals waiting until `release`. No root holds the notes, so
 * a relayed spend's quote prices the inline commit (`newRoot`); with `committed`, a
 * `RootCommitted` uses the same root the app checks before it starts the proof.
 */
export async function fundedSealPool(
  page: Page,
  config: PoolConfig,
  commitment: bigint | readonly bigint[],
  deposit?: {
    position: string;
    assets: bigint;
    shares: bigint;
    salt: bigint;
    recoveryHash: string;
  },
  {
    committed = false,
    aaveAprBps = 0,
  }: { committed?: boolean; aaveAprBps?: number } = {},
) {
  // One past the empty pool's head: an account that already synced that one still reads this.
  const head = config.walletDeployment.fromBlock + 2;
  const leaves =
    typeof commitment === "bigint" ? [commitment] : [...commitment];
  // assets = shares × (totalAssets + 1) / (totalSupply + 10^6): whole numbers at these totals.
  const vault = { assets: 1000_000000n - 1n, supply: 10n ** 15n - 10n ** 6n };
  const blockHash = id("funded SealPool block");
  const logs = leaves.map((cm, index) => ({
    address: config.pool,
    ...events.encodeEventLog(events.getEvent("Deposit")!, [
      deposit?.position ?? config.sealPool!.positions[0].id,
      toBeHex(cm, 32),
      index,
      deposit?.assets ?? 1n,
      deposit?.shares ?? 1n,
      deposit?.recoveryHash ?? toBeHex(0, 32),
    ]),
    blockHash,
    blockNumber: toQuantity(head),
    transactionHash: id("test deposit " + index),
    transactionIndex: toQuantity(index),
    logIndex: toQuantity(index),
    removed: false,
  }));
  if (committed) {
    const root = await page.evaluate(
      async (commitments) => {
        const modulePath = "/src/stark-prover.ts";
        const { loadHelpers } = await import(/* @vite-ignore */ modulePath);
        const helpers = await loadHelpers();
        const tree = new helpers.PoolTree();
        try {
          tree.append(commitments);
          return tree.membership(commitments.length, [0]).root;
        } finally {
          tree.free();
        }
      },
      leaves.map((cm) => toBeHex(cm, 32)),
    );
    logs.push({
      address: config.pool,
      ...events.encodeEventLog(events.getEvent("RootCommitted")!, [
        root,
        leaves.length,
      ]),
      blockHash,
      blockNumber: toQuantity(head),
      transactionHash: id("test root commit"),
      transactionIndex: toQuantity(leaves.length),
      logIndex: toQuantity(leaves.length),
      removed: false,
    });
  }
  // The Aave positions' aToken: the pool's balance of it is what they hold (vault-math.ts).
  const aToken = "0x00000000000000000000000000000000000a7043";
  const pool = config.pool.toLowerCase();
  const aavePool = config.sealPool!.aavePool.toLowerCase();
  const uint = (value: bigint) => coder.encode(["uint256"], [value]);
  const totals = ({ to, data }: { to: string; data: string }) => {
    const method = data.slice(0, 10);
    const args = "0x" + data.slice(10);
    const at = String(to).toLowerCase();
    if (method === selector("nextIndex()")) return uint(BigInt(leaves.length));
    if (method === selector("previewRedeem(uint256,uint256)")) {
      const [position, shares] = coder.decode(["uint256", "uint256"], args);
      return uint(
        position >> 160n
          ? (shares * (vault.assets + 1n)) / (vault.supply + 1_000_000n)
          : shares,
      );
    }
    if (at === pool && method === selector("totalShares(uint256)")) {
      const [position] = coder.decode(["uint256"], args);
      return position >> 160n ? uint(vault.supply) : undefined;
    }
    if (at === pool && method === selector("aavePool()"))
      return coder.encode(["address"], [aavePool]);
    if (
      at === aavePool &&
      method === selector("getReserveNormalizedIncome(address)")
    )
      return uint(10n ** 27n);
    if (at === pool && method === selector("aTokenOf(address)"))
      return coder.encode(["address"], [aToken]);
    if (at === aToken && method === selector("balanceOf(address)"))
      return uint(vault.assets);
    if (at === aavePool && method === selector("getReserveData(address)")) {
      const reserve = Array(15).fill(0n);
      // The third word is the supply rate in ray units (10^27).
      reserve[2] = BigInt(aaveAprBps) * 10n ** 23n;
      return coder.encode(Array(15).fill("uint256"), reserve);
    }
    return undefined;
  };
  let gate: Promise<void> | undefined;
  let open = () => {};
  const held: string[] = [];
  const answer = (q: RpcRequest, result: unknown) => ({
    jsonrpc: "2.0",
    id: q.id,
    result,
  });
  layerPoolRpc(page, async (q) => {
    const total = q.method === "eth_call" ? totals(q.params[0]) : undefined;
    if (q.method === "eth_blockNumber") return answer(q, toQuantity(head));
    const asked = q.method === "eth_getBlockByNumber" && q.params[0];
    if (asked && (!asked.startsWith("0x") || Number(asked) >= head))
      return answer(q, {
        number: toQuantity(head),
        hash: blockHash,
        parentHash: id("SealPool head"),
        timestamp: toQuantity(Math.floor((await pageNow(page)) / 1000)),
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        gasLimit: "0x1c9c380",
        gasUsed: "0x0",
        miner: ZeroAddress,
        extraData: "0x",
        transactions: [],
        baseFeePerGas: "0x1",
      });
    if (q.method !== "eth_getLogs" && !total) return undefined;
    if (gate) {
      held.push(q.method);
      await gate;
    }
    if (total) return answer(q, total);
    const { address, fromBlock, toBlock } = q.params[0];
    let result = registrationLogs(config, q.params[0]);
    if (
      String(address).toLowerCase() === config.pool.toLowerCase() &&
      Number(fromBlock) <= head &&
      head <= Number(toBlock)
    ) {
      result = [
        ...result,
        ...logs.filter(
          (log) =>
            !q.params[0].topics?.some(
              (wanted: string | string[] | null, i: number) =>
                wanted && ![wanted].flat().includes(log.topics[i]),
            ),
        ),
      ];
    }
    return answer(q, result);
  });
  return {
    hold() {
      gate = new Promise((resolve) => (open = resolve));
    },
    release() {
      gate = undefined;
      open();
    },
    /** Reads held so far, by method. */
    held: () => [...held],
    /** The Aave positions earn: from the next read, 1,000 shares are worth `tokens` (6 decimals). */
    earn(tokens: bigint) {
      vault.assets = tokens - 1n;
    },
  };
}
