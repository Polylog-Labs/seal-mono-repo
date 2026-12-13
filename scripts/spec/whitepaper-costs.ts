/**
 * Price the receipts in Tables 5 and A1 of the SEAL whitepaper.
 *
 * The receipts use the Ethereum creation bytecode pinned at 0360331c, under Osaka rules.
 * Gas prices use the median base fee plus the median 50th-percentile priority fee over the
 * 30 whole UTC days before today,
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

interface Row {
  label: string;
  gas: number;
  calldataBytes: number;
  /** Divide this receipt across the actions in the summary table. */
  per?: number;
}

// Local Osaka receipts, 13 December 2026. The pool, consolidation and mixed-batch
// fixtures reproduce https://github.com/Polylog-Labs/seal-mono-repo/pull/142.
// The remaining actions use fresh proofs and the same pinned contracts. See Appendix A.
const receipts = {
  depositEth: { label: "Deposit ETH · idle", gas: 120_484, calldataBytes: 164 },
  depositToken: {
    label: "Deposit an ERC-20 · idle",
    gas: 134_603,
    calldataBytes: 164,
  },
  depositAave: {
    label: "Deposit an ERC-20 · Aave",
    gas: 203_754,
    calldataBytes: 164,
  },
  sponsored: {
    label: "Sponsored deposit with a permit",
    gas: 408_869,
    calldataBytes: 708,
  },
  sweep: {
    label: "Deposit-address sweep · first use",
    gas: 278_582,
    calldataBytes: 228,
  },
  commit: {
    label: "Commit a root · shared across deposits",
    gas: 1_028_479,
    calldataBytes: 4,
  },
  transfer: {
    label: "Private transfer · self-submitted",
    gas: 4_456_311,
    calldataBytes: 81_220,
  },
  transferTwo: {
    label: "Private transfer · two notes, relayed, fee note",
    gas: 4_478_156,
    calldataBytes: 82_372,
  },
  reclaimable: {
    label: "Reclaimable payment · relayed, fee note",
    gas: 4_447_693,
    calldataBytes: 80_900,
  },
  claim: {
    label: "Claim a reclaimable payment",
    gas: 4_411_904,
    calldataBytes: 81_604,
  },
  refund: {
    label: "Reclaim a payment after seven days",
    gas: 4_375_344,
    calldataBytes: 81_412,
  },
  withdraw: {
    label: "Withdraw an ERC-20 · idle, relayed",
    gas: 4_436_610,
    calldataBytes: 82_628,
  },
  withdrawEth: {
    label: "Withdraw ETH · one note, relayed",
    gas: 4_433_929,
    calldataBytes: 81_796,
  },
  withdrawTwo: {
    label: "Withdraw ETH · two notes, relayed",
    gas: 4_482_407,
    calldataBytes: 82_372,
  },
  withdrawAave: {
    label: "Withdraw from Aave with yield",
    gas: 4_611_992,
    calldataBytes: 82_180,
  },
  consolidate: {
    label: "Merge three notes into one",
    gas: 4_578_538,
    calldataBytes: 88_932,
  },
  mergeEight: {
    label: "Merge eight notes into one",
    gas: 4_668_982,
    calldataBytes: 88_484,
  },
  mergeFee: {
    label: "Pay the relayer for a merge",
    gas: 4_364_504,
    calldataBytes: 82_564,
  },
  intent: {
    label: "Intent fill with a 10 bps fee",
    gas: 4_627_739,
    calldataBytes: 81_540,
  },
  orders: {
    label: "Intent fill · two orders, two proofs",
    gas: 9_244_282,
    calldataBytes: 164_484,
  },
  rfq: {
    label: "RFQ trade · both legs",
    gas: 8_790_619,
    calldataBytes: 162_436,
  },
  call: {
    label: "Contract call · ETH output redeposited",
    gas: 4_712_284,
    calldataBytes: 83_364,
  },
  verifyTransfer: {
    label: "Verify only · transfer proof",
    gas: 4_189_650,
    calldataBytes: 81_764,
  },
  verifyMerge: {
    label: "Verify only · eight-note merge proof",
    gas: 4_330_421,
    calldataBytes: 89_476,
  },
  fri: {
    label: "Mixed batch · authenticate FRI paths",
    gas: 2_302_970,
    calldataBytes: 57_284,
  },
  inputs: {
    label: "Mixed batch · authenticate input paths",
    gas: 2_478_560,
    calldataBytes: 61_700,
  },
  certify: {
    label: "Mixed batch · certify",
    gas: 9_676_530,
    calldataBytes: 80_772,
  },
  settle: {
    label: "Mixed batch · settle",
    gas: 2_040_587,
    calldataBytes: 4_516,
  },
  batch1: {
    label: "Batch of 1 ETH withdrawal",
    gas: 14_730_460,
    calldataBytes: 199_536,
  },
  batch2: {
    label: "Batch of 2 ETH withdrawals",
    gas: 15_106_585,
    calldataBytes: 201_520,
  },
  batch4: {
    label: "Batch of 4 ETH withdrawals",
    gas: 15_500_229,
    calldataBytes: 199_024,
  },
  batch8: {
    label: "Batch of 8 ETH withdrawals",
    gas: 16_531_256,
    calldataBytes: 200_112,
  },
  batch16: {
    label: "Batch of 16 ETH withdrawals",
    gas: 18_810_536,
    calldataBytes: 207_760,
  },
};

function total(label: string, calls: Row[]): Row {
  return {
    label,
    gas: calls.reduce((sum, call) => sum + call.gas, 0),
    calldataBytes: calls.reduce((sum, call) => sum + call.calldataBytes, 0),
  };
}

const mixed = total("Mixed batch · eight actions in total", [
  receipts.fri,
  receipts.inputs,
  receipts.certify,
  receipts.settle,
]);
const mergeTotal = total("Merge eight notes including the fee payment", [
  receipts.mergeFee,
  receipts.mergeEight,
]);

const TABLE: Row[] = [
  receipts.depositEth,
  receipts.sponsored,
  receipts.sweep,
  receipts.commit,
  receipts.transfer,
  receipts.transferTwo,
  receipts.claim,
  receipts.refund,
  receipts.withdraw,
  receipts.withdrawTwo,
  receipts.withdrawAave,
  receipts.consolidate,
  receipts.intent,
  receipts.rfq,
  receipts.call,
  { ...mixed, label: "Mixed batch of 8 · per action", per: 8 },
  {
    ...receipts.batch16,
    label: "Batch of 16 ETH withdrawals · per withdrawal",
    per: 16,
  },
];

const APPENDIX: Row[] = [
  receipts.depositEth,
  receipts.depositToken,
  receipts.depositAave,
  receipts.sponsored,
  receipts.sweep,
  receipts.commit,
  receipts.transfer,
  receipts.transferTwo,
  receipts.reclaimable,
  receipts.claim,
  receipts.refund,
  receipts.withdraw,
  receipts.withdrawEth,
  receipts.withdrawTwo,
  receipts.withdrawAave,
  receipts.consolidate,
  receipts.mergeEight,
  receipts.mergeFee,
  mergeTotal,
  receipts.intent,
  receipts.orders,
  receipts.rfq,
  receipts.call,
  receipts.verifyTransfer,
  receipts.verifyMerge,
  receipts.fri,
  receipts.inputs,
  receipts.certify,
  receipts.settle,
  mixed,
  receipts.batch1,
  receipts.batch2,
  receipts.batch4,
  receipts.batch8,
  receipts.batch16,
];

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
  const per = row.per ?? 1;
  const gas = row.gas / per;
  const bytes = group(row.calldataBytes / per);
  const cells = [
    row.label,
    group(gas),
    bytes,
    dollars(usd(gas, Number(typical))),
    dollars(usd(gas, fixedWei)),
  ];
  console.log(md ? `| ${cells.join(" | ")} |` : `${cells.join(" & ")} \\\\`);
}
