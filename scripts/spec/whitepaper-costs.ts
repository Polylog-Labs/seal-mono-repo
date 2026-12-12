/**
 * The whitepaper's price-per-action table (docs/protocol/WHITEPAPER.tex, Table "costs", and its
 * Markdown copy): the measured gas of each user action priced at Ethereum mainnet's 30-day median
 * gas price and ETH price, and at a fixed 1 gwei for comparison.
 *
 * Gas comes from config/measured-gas.json (`just measure-gas`, mainnet fork) and
 * config/whitepaper-gas.json (the local Anvil and Geth runs the paper cites). The gas price is the median
 * base fee plus the median 50th-percentile priority fee over the 30 whole UTC days before today,
 * sampled as 90 runs of 128 blocks (one every eight hours) read with `eth_feeHistory` from the
 * first public RPC that answers. The ETH price is the median of those days' closes in Coinbase's public daily candles.
 * Requests carry no identifying data. --snapshot FILE saves the result and reuses it.
 *
 *   node --experimental-strip-types scripts/spec/whitepaper-costs.ts [--md] [--appendix] [--snapshot FILE]
 *
 * Prints the caption values and the rows of the table, or of Table A1 with --appendix, as LaTeX or
 * (--md) Markdown, to paste into both copies of the paper.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const RPCS = [
  "https://ethereum-rpc.publicnode.com",
  "https://rpc.flashbots.net",
  "https://eth.drpc.org",
  "https://1rpc.io/eth",
];
const FIXED_GWEI = 1;

interface Measurement {
  id: string;
  gas: number;
  /** Absent for a receipt recorded before calldata was logged. */
  calldataBytes?: number;
}
interface Row {
  label: string;
  source: "fork" | "anvil";
  id: string;
  /** Divide the receipt's gas and calldata by this many actions. */
  per?: number;
}

const TABLE: Row[] = [
  { label: "Deposit ETH · idle", source: "fork", id: "deposit-idle" },
  {
    label: "Sponsored deposit with a permit · relayed †",
    source: "anvil",
    id: "sponsored-deposit",
  },
  {
    label: "Deposit-address sweep · deploys the address †",
    source: "anvil",
    id: "deposit-address-sweep",
  },
  {
    label: "Commit a root (shared by all deposits since the last)",
    source: "fork",
    id: "commit-root",
  },
  {
    label: "Private payment · two notes, relayed, fee note",
    source: "fork",
    id: "transfer-2-relayed",
  },
  {
    label: "Claim a payment · relayed, fee note",
    source: "fork",
    id: "transfer-1-relayed",
  },
  {
    label: "Reclaim a payment after seven days †",
    source: "anvil",
    id: "refund",
  },
  {
    label: "Withdraw ETH · two notes, relayed, public fee",
    source: "fork",
    id: "withdraw-2-relayed",
  },
  {
    label: "Withdraw ETH in a batch of 8, per action ‡",
    source: "anvil",
    id: "batch-8",
    per: 8,
  },
  {
    label: "Withdraw ETH in a batch of 16, per action ‡",
    source: "anvil",
    id: "batch-16",
    per: 16,
  },
  {
    label: "Withdraw from Aave with yield †",
    source: "anvil",
    id: "withdraw-aave",
  },
  {
    label: "Intent fill with a 10 bps fill fee †",
    source: "anvil",
    id: "intent-fill",
  },
  { label: "RFQ trade · both legs †", source: "anvil", id: "rfq" },
  { label: "Merge 8 notes into one", source: "fork", id: "consolidate-8" },
  {
    label: "Contract call · output redeposited †",
    source: "anvil",
    id: "contract-call",
  },
];

const APPENDIX: Row[] = [
  { label: "Deposit ETH · idle", source: "fork", id: "deposit-idle" },
  {
    label: "Commit a root (the relayer's keeper)",
    source: "fork",
    id: "commit-root",
  },
  {
    label: "Claim a payment · one note, relayed, fee note",
    source: "fork",
    id: "transfer-1-relayed",
  },
  {
    label: "Private payment · two notes, relayed, fee note",
    source: "fork",
    id: "transfer-2-relayed",
  },
  {
    label: "Withdraw ETH · two notes, relayed, public fee",
    source: "fork",
    id: "withdraw-2-relayed",
  },
  { label: "Merge 8 notes into one", source: "fork", id: "consolidate-8" },
  {
    label: "Merge notes through a relayer · its fee transact and the merge",
    source: "fork",
    id: "consolidate-relayed",
  },
  { label: "Deposit ETH · idle †", source: "anvil", id: "deposit-eth-idle" },
  {
    label: "Deposit an ERC-20 · idle †",
    source: "anvil",
    id: "deposit-erc20-idle",
  },
  {
    label: "Deposit an ERC-20 · Aave †",
    source: "anvil",
    id: "deposit-erc20-aave",
  },
  {
    label: "Sponsored deposit with a permit · relayed †",
    source: "anvil",
    id: "sponsored-deposit",
  },
  {
    label: "Deposit-address sweep · deploys the address †",
    source: "anvil",
    id: "deposit-address-sweep",
  },
  {
    label: "Private payment · self-submitted †",
    source: "anvil",
    id: "transfer-self",
  },
  {
    label: "Private payment · relayed, fee note †",
    source: "anvil",
    id: "transfer-relayed",
  },
  { label: "Claim a reclaimable payment †", source: "anvil", id: "claim" },
  {
    label: "Refund a reclaimable payment after seven days †",
    source: "anvil",
    id: "refund",
  },
  {
    label: "Withdraw an ERC-20 · idle, relayed †",
    source: "anvil",
    id: "withdraw-erc20",
  },
  {
    label: "Withdraw ETH · idle, relayed †",
    source: "anvil",
    id: "withdraw-eth",
  },
  {
    label: "Withdraw from Aave with yield †",
    source: "anvil",
    id: "withdraw-aave",
  },
  {
    label: "Intent fill with a 10 bps fill fee †",
    source: "anvil",
    id: "intent-fill",
  },
  {
    label: "Intent fill · two open orders, two proofs †",
    source: "anvil",
    id: "intent-fill-two",
  },
  { label: "RFQ trade · both legs †", source: "anvil", id: "rfq" },
  {
    label: "Merge 3 notes and 5 dummies · third-party submitter †",
    source: "anvil",
    id: "consolidate-3",
  },
  {
    label: "Contract call · output redeposited †",
    source: "anvil",
    id: "contract-call",
  },
  {
    label: "Verify only · transfer fixture †",
    source: "anvil",
    id: "verify-transfer",
  },
  {
    label: "Batch of 1 ETH withdrawal · four transactions ‡",
    source: "anvil",
    id: "batch-1",
  },
  {
    label: "Batch of 2 ETH withdrawals · four transactions ‡",
    source: "anvil",
    id: "batch-2",
  },
  {
    label: "Batch of 4 ETH withdrawals · four transactions ‡",
    source: "anvil",
    id: "batch-4",
  },
  {
    label: "Batch of 8 ETH withdrawals · four transactions ‡",
    source: "anvil",
    id: "batch-8",
  },
  {
    label: "Batch of 16 ETH withdrawals · four transactions ‡",
    source: "anvil",
    id: "batch-16",
  },
];

const read = async (path: string) =>
  JSON.parse(await readFile(new URL(`../../${path}`, import.meta.url), "utf8"));

/**
 * The first answer from the public RPCs that `accept` takes. Public endpoints rate-limit and some
 * refuse older blocks, so each round tries every endpoint, and a later round waits longer.
 */
async function rpc(
  method: string,
  params: unknown[],
  accept: (result: unknown) => boolean = (r) => r !== undefined && r !== null,
) {
  for (let round = 0; round < 8; round++) {
    for (const url of RPCS) {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await response.json()) as { result?: unknown };
        if (accept(body.result)) return body.result;
      } catch {
        // Try the next public RPC.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000 * (round + 1)));
  }
  throw new Error(`no public RPC answered ${method}`);
}

const median = (values: bigint[]) => {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.floor(sorted.length / 2)];
};

const fork = await read("config/measured-gas.json");
const anvil = await read("config/whitepaper-gas.json");
assert.equal(fork.version, 1, "config/measured-gas.json version");
assert.equal(anvil.version, 1, "config/whitepaper-gas.json version");
const find = (row: Row): Measurement => {
  const list: Measurement[] =
    row.source === "fork" ? fork.measurements : anvil.measurements;
  const found = list.find((m) => m.id === row.id);
  assert.ok(found, `no ${row.source} measurement ${row.id}`);
  return found;
};

const DAYS = 30;
const SAMPLES = 90;
const SAMPLE_BLOCKS = 128;
const CANDLES =
  "https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=86400";

interface Prices {
  /** The window: DAYS whole UTC days ending at `end` (exclusive), and its first and last block. */
  end: string;
  firstBlock: string;
  lastBlock: string;
  /** Median base fee and median 50th-percentile tip over the sampled blocks, in wei. */
  baseFee: string;
  tip: string;
  /** Median of the window's daily ETH-USD closes. */
  eth: number;
}

/** The first block with a timestamp at or after `seconds`. */
async function blockAt(seconds: number, head: number): Promise<number> {
  // Twelve-second slots: the window starts well within twice DAYS of blocks before the head.
  let lo = head - 2 * DAYS * 7_200;
  let hi = head;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const block = (await rpc("eth_getBlockByNumber", [
      `0x${mid.toString(16)}`,
      false,
    ])) as { timestamp: string };
    if (Number(BigInt(block.timestamp)) < seconds) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function fetchPrices(): Promise<Prices> {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  const endSeconds = end.getTime() / 1000;
  const startSeconds = endSeconds - DAYS * 86_400;
  const head = Number(BigInt((await rpc("eth_blockNumber", [])) as string));
  const first = await blockAt(startSeconds, head);
  const last = (await blockAt(endSeconds, head)) - 1;
  // SAMPLES runs of SAMPLE_BLOCKS consecutive blocks, the k-th ending at the k-th of SAMPLES
  // equal parts of the window: one run every eight hours, at a time of day that rotates. Public
  // RPCs refuse or rate-limit long ranges of older blocks, so the window is sampled.
  const span = last - first + 1;
  const chunks: [number, number][] = [];
  for (let k = 1; k <= SAMPLES; k++) {
    const to = first + Math.floor((k * span) / SAMPLES) - 1;
    chunks.push([to - SAMPLE_BLOCKS + 1, to]);
  }
  const baseFees: bigint[] = [];
  const tips: bigint[] = [];
  for (let i = 0; i < chunks.length; i += 2) {
    const results = await Promise.all(
      chunks.slice(i, i + 2).map(async ([from, to]) => {
        const count = to - from + 1;
        const h = (await rpc(
          "eth_feeHistory",
          [`0x${count.toString(16)}`, `0x${to.toString(16)}`, [50]],
          (r) =>
            !!r &&
            Number(BigInt((r as { oldestBlock: string }).oldestBlock)) ===
              from &&
            (r as { reward?: unknown[] }).reward?.length === count,
        )) as {
          oldestBlock: string;
          baseFeePerGas: string[];
          reward: string[][];
        };
        assert.equal(Number(BigInt(h.oldestBlock)), from, "feeHistory window");
        // baseFeePerGas ends with one extra entry, for the block after `to`.
        return {
          base: h.baseFeePerGas.slice(0, -1).map(BigInt),
          tip: h.reward.map((r) => BigInt(r[0])),
        };
      }),
    );
    for (const r of results) {
      baseFees.push(...r.base);
      tips.push(...r.tip);
    }
    process.stderr.write(
      `\r${baseFees.length} of ${SAMPLES * SAMPLE_BLOCKS} sampled blocks`,
    );
  }
  assert.equal(baseFees.length, SAMPLES * SAMPLE_BLOCKS, "every sampled block");
  assert.equal(tips.length, SAMPLES * SAMPLE_BLOCKS, "every sampled block");
  const range = `&start=${new Date(startSeconds * 1000).toISOString()}&end=${new Date((endSeconds - 1) * 1000).toISOString()}`;
  const candles = (await (
    await fetch(CANDLES + range, { signal: AbortSignal.timeout(15_000) })
  ).json()) as number[][];
  const closes = candles
    .filter(([t]) => t >= startSeconds && t < endSeconds)
    .map((c) => c[4])
    .sort((x, y) => x - y);
  assert.equal(closes.length, DAYS, "one close per day");
  return {
    end: end.toISOString(),
    firstBlock: String(first),
    lastBlock: String(last),
    baseFee: median(baseFees).toString(),
    tip: median(tips).toString(),
    eth: (closes[DAYS / 2 - 1] + closes[DAYS / 2]) / 2,
  };
}
// --snapshot FILE: reuse the prices saved in FILE, or fetch them and save them there, so that
// several runs (LaTeX, Markdown, appendix) price every table alike.
const snapshotAt = process.argv.indexOf("--snapshot");
const snapshot = snapshotAt < 0 ? undefined : process.argv[snapshotAt + 1];
let prices: Prices;
try {
  assert.ok(snapshot);
  prices = JSON.parse(await readFile(snapshot, "utf8"));
} catch {
  prices = await fetchPrices();
  if (snapshot)
    await writeFile(snapshot, JSON.stringify(prices, null, 2) + "\n");
}
const baseFee = BigInt(prices.baseFee);
const tip = BigInt(prices.tip);
const typical = baseFee + tip;
const eth = prices.eth;
assert.ok(eth > 0, "ETH price");

const gwei = (wei: bigint) => Number(wei) / 1e9;
const usd = (gas: number, weiPerGas: number) => (gas * weiPerGas * eth) / 1e18;
const group = (n: number) => Math.round(n).toLocaleString("en-US");
const fixedWei = FIXED_GWEI * 1e9;

const day = new Date(prices.end).toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
console.log(
  `% median base fee ${gwei(baseFee).toFixed(3)} gwei, median tip ${gwei(tip).toFixed(3)} gwei ` +
    `(blocks ${prices.firstBlock}-${prices.lastBlock}), ETH median close $${eth.toFixed(2)}, ` +
    `${DAYS} days to ${day}`,
);
const md = process.argv.includes("--md");
const dollars = (n: number) => (md ? `$${n.toFixed(2)}` : `\\$${n.toFixed(2)}`);
for (const row of process.argv.includes("--appendix") ? APPENDIX : TABLE) {
  const m = find(row);
  const per = row.per ?? 1;
  const gas = m.gas / per;
  const bytes =
    m.calldataBytes === undefined ? "—" : group(m.calldataBytes / per);
  const cells = [
    row.label,
    group(gas),
    bytes,
    dollars(usd(gas, Number(typical))),
    dollars(usd(gas, fixedWei)),
  ];
  console.log(md ? `| ${cells.join(" | ")} |` : `${cells.join(" & ")} \\\\`);
}
