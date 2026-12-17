import { readFileSync } from "node:fs";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  parseUnits,
  toQuantity,
} from "ethers";
import type { SealPoolDeployment } from "../../src/types";

export const environment = JSON.parse(
  readFileSync(process.env.SEAL_APP_INTEGRATION!, "utf8"),
) as {
  url: string;
  directory: string;
  relayerUrl: string;
  executor: string;
  routeSolver: string;
  forkBlock: number;
  builder?: "fallback" | "restart" | "expiry";
  maker?: { mode: string; stable?: boolean; status: string };
  rpcUrl: string;
  config: {
    accounts: string[];
    chainId: number;
    fork?: { chainId: number };
    sealPool: SealPoolDeployment;
  };
};
export const config = environment.config;
export const positions = config.sealPool.positions;
export const units = (symbol: string, amount: string) =>
  parseUnits(amount, listed(symbol).decimals);
export function forkAddress(
  name: "convertAdapter" | "intentAdapter" | "rfqAdapter",
) {
  const address = config.sealPool[name];
  if (!address) throw new Error("Missing fork address for " + name);
  return address;
}

export function listed(symbol: string) {
  const position = positions.find((p) => p.symbol === symbol);
  if (!position) throw new Error("Unknown fork token " + symbol);
  return position;
}
export const token = (symbol: string) =>
  new Contract(
    listed(symbol).token,
    ["function balanceOf(address) view returns(uint256)"],
    rpc,
  );
export const rpc = new JsonRpcProvider(environment.rpcUrl, config.chainId, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 250;

/** Rewinding Anvil also rewinds its height. The relayer remembers the highest
 * announced block, including blocks mined while the fork clock was ahead.
 * Advance past that height without moving the clock forward again. */
export async function restoreForkClock(snapshot: string) {
  let highest: number;
  let reverted: boolean;
  try {
    highest = await rpc.getBlockNumber();
  } finally {
    reverted = await rpc.send("evm_revert", [snapshot]);
  }
  if (reverted !== true) throw new Error("Could not restore the fork snapshot");
  const restored = await rpc.getBlockNumber();
  await rpc.send("anvil_mine", [
    toQuantity(Math.max(1, highest + 1 - restored)),
    "0x0",
  ]);
  if ((await rpc.getBlockNumber()) <= highest)
    throw new Error("Fork did not advance past the temporary blocks");
}

/** Anvil test account 8: funded by the fork launcher, and used by no other part of the stack. */
const FUNDER = 8;

/**
 * A fresh public wallet holding `tokens` (by symbol, in whole units) and `eth`. Tokens are real
 * mainnet tokens on the fork, sent from a funded test account that is not the relayer's executor,
 * so nothing here touches the relayer's nonces.
 */
export async function fundedWallet(
  tokens: Record<string, string> = {},
  eth = "0",
) {
  const wallet = Wallet.createRandom();
  await rpc.send("anvil_setBalance", [
    wallet.address,
    toQuantity(parseUnits(eth, 18)),
  ]);
  // ETH-only bootstrap and exit rehearsals may have no token funder.
  if (Object.keys(tokens).length === 0) return wallet;
  const funder = await rpc.getSigner(FUNDER);
  for (const [symbol, amount] of Object.entries(tokens)) {
    const position = config.sealPool.positions.find((p) => p.symbol === symbol);
    if (!position) throw new Error(`Unlisted fork token ${symbol}`);
    const token = new Contract(
      position.token,
      ["function transfer(address,uint256) returns (bool)"],
      funder,
    );
    await (
      await token.transfer(
        wallet.address,
        parseUnits(amount, position.decimals),
      )
    ).wait();
  }
  return wallet;
}

export async function eventually<T>(
  what: string,
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  seconds = 180,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (accept(last)) return last;
    } catch {
      // Transient reads retry until the deadline.
    }
    if (Date.now() > end)
      throw new Error(`Timed out waiting for ${what} (last: ${String(last)})`);
    await new Promise((done) => setTimeout(done, 500));
  }
}

/** Every transaction mined since `fromBlock` that `keep` accepts. */
export async function transactionsSince(
  fromBlock: number,
  keep: (tx: { from: string; to: string | null }) => boolean,
) {
  const head = await rpc.getBlockNumber();
  const found = [];
  for (let n = fromBlock; n <= head; n++) {
    const block = await rpc.getBlock(n, true);
    for (const tx of block?.prefetchedTransactions ?? [])
      if (keep(tx)) found.push(tx);
  }
  return found;
}

/** The relayer's executor transactions since `fromBlock`: what the relayer itself submitted. */
