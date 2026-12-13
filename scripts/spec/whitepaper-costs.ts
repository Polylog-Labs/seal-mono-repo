/**
 * Reproduce Tables 5, 6 and A1 of the SEAL whitepaper.
 *
 * The default is the published price snapshot, offline. Use --live for current prices.
 * Gas prices use the median base fee plus the median 50th-percentile priority fee over the
 * 30 whole UTC days before today, sampled as 90 runs of 128 blocks (one every eight hours) read with `eth_feeHistory` from the
 * first public RPC that answers. The ETH price is the median of those days' closes in Coinbase's public daily candles.
 * Requests carry no identifying data. --snapshot FILE saves the result and reuses it.
 *
 *   node --experimental-strip-types scripts/spec/whitepaper-costs.ts [--md] [--batches | --appendix] [--live | --snapshot FILE]
 *
 * Print Table 5 by default, Table 6 with --batches, or Table A1 with --appendix.
 * Output LaTeX or, with --md, Markdown.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import benchmark from "../../benchmarks/2026-12-13.json" with { type: "json" };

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

const { receipts } = benchmark;

function total(
  label: string,
  calls: Pick<Row, "gas" | "calldataBytes">[],
): Row {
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
  receipts["consolidate-fee"],
  receipts["consolidate-8"],
]);

const batches = Object.entries(benchmark.withdrawalBatches).map(
  ([count, calls]) => ({
    ...total(
      `Batch of ${count} ETH withdrawal${count === "1" ? "" : "s"}`,
      Object.values(calls),
    ),
    count: Number(count),
  }),
);
const full = batches.find((batch) => batch.count === 16);
assert.ok(full, "missing full withdrawal batch");

const TABLE: Row[] = [
  receipts["deposit-eth-idle"],
  receipts["sponsored-deposit"],
  receipts["deposit-address-sweep"],
  receipts["commit-root"],
  receipts["transfer-self"],
  receipts["transfer-relayed"],
  receipts.claim,
  receipts.refund,
  receipts["withdraw-erc20"],
  receipts["withdraw-eth-two"],
  receipts["withdraw-aave"],
  receipts["consolidate-3"],
  receipts["intent-fill"],
  receipts.rfq,
  receipts["contract-call"],
  { ...mixed, label: "Mixed batch of 8 · per action", per: 8 },
  {
    ...full,
    label: "Batch of 16 ETH withdrawals · per withdrawal",
    per: full.count,
  },
];

const APPENDIX: Row[] = [
  receipts["deposit-eth-idle"],
  receipts["deposit-erc20-idle"],
  receipts["deposit-erc20-aave"],
  receipts["sponsored-deposit"],
  receipts["deposit-address-sweep"],
  receipts["commit-root"],
  receipts["transfer-self"],
  receipts["transfer-relayed"],
  receipts["transfer-reclaimable"],
  receipts.claim,
  receipts.refund,
  receipts["withdraw-erc20"],
  receipts["withdraw-eth"],
  receipts["withdraw-eth-two"],
  receipts["withdraw-aave"],
  receipts["consolidate-3"],
  receipts["consolidate-8"],
  receipts["consolidate-fee"],
  mergeTotal,
  receipts["intent-fill"],
  receipts["intent-fill-two"],
  receipts.rfq,
  receipts["contract-call"],
  receipts["verify-transfer"],
  receipts["verify-consolidate"],
  receipts.fri,
  receipts.inputs,
  receipts.certify,
  receipts.settle,
  mixed,
  ...batches,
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

const DAYS = benchmark.prices.days;
const SAMPLES = 90;
const SAMPLE_BLOCKS = 128;
const CANDLES =
  "https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=86400";

interface Prices {
  /** The window: DAYS whole UTC days ending at `end` (exclusive), and its first and last block. */
  end: string;
  // The paper records rounded medians without the underlying block interval.
  firstBlock?: string;
  lastBlock?: string;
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
const md = process.argv.includes("--md");
const group = (n: number) => Math.round(n).toLocaleString("en-US");
function printRow(cells: string[]) {
  console.log(md ? `| ${cells.join(" | ")} |` : `${cells.join(" & ")} \\\\`);
}

if (process.argv.includes("--batches")) {
  assert.ok(
    !process.argv.includes("--appendix"),
    "choose --batches or --appendix",
  );
  for (const { count, gas } of batches) {
    const average = gas / count;
    const delta = Math.round(
      100 * (average / receipts["withdraw-eth-two"].gas - 1),
    );
    const sign = delta < 0 ? (md ? "−" : "$-$") : md ? "+" : "$+$";
    printRow([
      String(count),
      group(gas),
      group(average),
      sign + Math.abs(delta) + (md ? "%" : "\\%"),
    ]);
  }
  process.exit(0);
}

async function tablePrices(): Promise<Prices> {
  const index = process.argv.indexOf("--snapshot");
  if (index < 0)
    return process.argv.includes("--live") ? fetchPrices() : benchmark.prices;
  assert.ok(
    !process.argv.includes("--live"),
    "choose --live or --snapshot FILE",
  );
  const path = process.argv[index + 1];
  assert.ok(path && !path.startsWith("--"), "expected --snapshot FILE");
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const prices = await fetchPrices();
  await writeFile(path, JSON.stringify(prices, null, 2) + "\n");
  return prices;
}

const prices = await tablePrices();
const baseFee = BigInt(prices.baseFee);
const tip = BigInt(prices.tip);
const typical = baseFee + tip;
const eth = prices.eth;
assert.ok(eth > 0, "ETH price");

const gwei = (wei: bigint) => Number(wei) / 1e9;
const usd = (gas: number, weiPerGas: number) => (gas * weiPerGas * eth) / 1e18;
const fixedWei = FIXED_GWEI * 1e9;

const day = new Date(prices.end).toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const range =
  prices.firstBlock && prices.lastBlock
    ? ` (blocks ${prices.firstBlock}-${prices.lastBlock})`
    : "";
console.log(
  `% median base fee ${gwei(baseFee).toFixed(3)} gwei, median tip ${gwei(tip).toFixed(3)} gwei${range}` +
    `, ETH median close $${eth.toFixed(2)}, ` +
    `${DAYS} days to ${day}`,
);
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
  printRow(cells);
}
