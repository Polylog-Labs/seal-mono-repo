import { describe, expect, it, vi } from "vitest";
import { toBeHex, ZeroHash, type Block, type Interface } from "ethers";
import {
  DEPOSIT_ADAPTER,
  DEPOSIT_ADDRESS_FACTORY,
  RFQ_ADAPTER,
  PoolView,
  createRootPhrase,
  emptyPositionWalletState,
  type PoolEvent,
  type PoolPosition,
} from "@seal-pool/sdk/stark";
import { loadNodeProver } from "../../../../seal-pool/packages/sdk/src/stark/testProver";
import { CHAIN_ID, POOL, h32 } from "../../test-support/pool-state";
import deployment from "../../test-support/fork-deployment";
import { operatorHealth } from "../relayer-stats";
import { accountRpc } from "../rpc";
import { poolHistoryFor } from "../seal-wallet";
import type { SealPoolDeployment } from "../types";
import { makerActivity } from "./account";
import {
  earnedFees,
  feeBuckets,
  feeSeries,
  readFeeLedger,
  WrongDeployment,
  WrongExecutor,
} from "./fees";
import {
  blockDays,
  operatorEvents,
  readHistory,
  type History,
} from "./history";
import {
  dollars,
  poolBalances,
  poolStats,
  volumeOf,
  type Snapshot,
} from "./stats";

const address = (n: number) => toBeHex(n, 20);
const executor = address(111);
const idle: PoolPosition = {
  token: address(100),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
  id: toBeHex(100, 32),
};
const aave: PoolPosition = {
  ...idle,
  mode: "aave",
  id: toBeHex((1n << 160n) + 100n, 32),
};
const seal = {
  chainId: Number(CHAIN_ID),
  pool: POOL,
  deploymentBlock: 1,
  positions: [idle, aave],
  rfqAdapter: address(1),
  depositAdapter: address(2),
  depositAddressFactory: address(3),
} satisfies SealPoolDeployment;
const head = { number: 7, hash: h32(21), timestamp: 432_000 };
const tx = h32(30);
const action = (
  index: number,
  firstIndex: number,
  nf: string,
  cm: string,
): Extract<PoolEvent, { event: "Transact" }> => ({
  tx,
  block: head.number,
  index,
  firstIndex,
  event: "Transact",
  nf: [nf, ZeroHash],
  cm: [cm, h32(index + 60), h32(index + 70)],
  hint: ZeroHash,
  memoHash: ZeroHash,
});

it("uses only the selected deployment’s public health fields", async () => {
  const health = {
    chainId: seal.chainId,
    pool: POOL,
    ok: true,
    executor: { address: executor, balanceEth: "0.03", fundingRequired: false },
    solver: {
      address: address(222),
      balanceEth: "0.002",
      contract: address(333),
    },
    maker: { state: "quoting", openQuotes: 3, inventory: { USDC: "secret" } },
  };
  const read = () =>
    operatorHealth(seal, "https://relay.example", new AbortController().signal);
  const fetch = vi.fn(async () => Response.json(health));
  vi.stubGlobal("fetch", fetch);
  try {
    expect(await read()).toEqual({
      executor,
      live: true,
      gas: "0.03",
      solver: { address: address(222), gas: "0.002" },
      maker: "quoting",
      quotes: 3,
      paused: false,
      funding: false,
      paper: false,
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://relay.example/relay/health",
      expect.objectContaining({
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      }),
    );
    health.solver.balanceEth = "NaN";
    expect((await read()).solver).toEqual({
      address: address(222),
      gas: undefined,
    });
    for (const invalid of ["invalid", address(0), ""]) {
      health.solver.address = invalid;
      expect((await read()).solver).toBeUndefined();
    }
    health.pool = address(123);
    await expect(read()).rejects.toThrow("Different deployment");
    health.pool = POOL;
    health.chainId++;
    await expect(read()).rejects.toThrow("Different deployment");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("dates the whole pool across midnight in UTC, including quiet days", async () => {
  const day = await blockDays([20, 13, 11, 12, 11, 14], async (block) =>
    block < 13 ? 86_399 : block === 20 ? 259_200 : 86_400,
  );
  expect([...day.entries()].sort()).toEqual([
    [11, 0],
    [12, 0],
    [13, 1],
    [14, 1],
    [20, 3],
  ]);
  const oneDay = vi.fn(async () => 86_403);
  expect((await blockDays([1, 2, 3, 4], oneDay)).size).toBe(4);
  expect(oneDay).toHaveBeenCalledTimes(2);
  expect((await blockDays([], oneDay)).size).toBe(0);
});

it("counts withdrawals, deposits, sweeps and rescues once and filters by executor", () => {
  const payout: PoolEvent = {
    event: "Payout",
    tx,
    block: 7,
    index: 1,
    positionId: aave.id,
    shares: "3000",
    assets: "2000",
    recipient: address(5),
    relayer: executor,
    fee: "10",
  };
  const logs: PoolEvent[] = [
    payout,
    { ...payout, index: 2, relayer: address(4) },
    {
      event: "Deposit",
      tx,
      block: 7,
      index: 3,
      positionId: idle.id,
      cm: h32(4),
      leaf: 0,
      amount: "1",
      shares: "1",
      hint: ZeroHash,
    },
  ];
  const emit = (
    abi: Interface,
    address: string,
    index: number,
    event: string,
    values: unknown[],
  ) => ({
    address,
    blockNumber: 7,
    transactionHash: tx,
    index,
    ...abi.encodeEventLog(event, values),
  });
  const deposit = emit(
    DEPOSIT_ADAPTER,
    seal.depositAdapter,
    4,
    "SponsoredDeposit",
    [address(4), idle.id, executor, 100, 3, 97, h32(6), ZeroHash],
  );
  const events = operatorEvents(seal, logs, [
    deposit,
    deposit,
    emit(DEPOSIT_ADDRESS_FACTORY, seal.depositAddressFactory, 5, "Swept", [
      address(5),
      executor,
      50,
      4,
      h32(4),
    ]),
    emit(DEPOSIT_ADDRESS_FACTORY, seal.depositAddressFactory, 6, "Rescued", [
      address(6),
      idle.token,
      address(7),
      80,
      5,
      executor,
    ]),
    emit(RFQ_ADAPTER, seal.rfqAdapter, 7, "RfqSettled", [
      h32(11),
      h32(12),
      h32(13),
    ]),
  ]);
  expect(events.settlements).toEqual([
    {
      tx,
      index: 7,
      block: 7,
      tradeHash: h32(11),
      makerNote: h32(12),
      takerNote: h32(13),
    },
  ]);
  const days = new Map([[7, 5]]);
  const { fees } = earnedFees(
    { ...events, view: new PoolView(head, logs), days },
    executor,
  );
  expect(fees.map((row) => row.amount)).toEqual([10n, 3n, 4n, 5n]);
  expect(
    feeSeries(fees, days, seal.positions).get(idle.token)?.days.get(5),
  ).toEqual({ public: 22n, note: 0n });
});

it("reads only new blocks on refresh and drops a replaced branch before tallying fees", async () => {
  const config = { ...deployment, sealPool: seal, pool: seal.pool };
  const rpc = accountRpc(config);
  const sync = vi.spyOn(poolHistoryFor(config), "sync");
  const logs = vi.spyOn(rpc, "getLogs").mockResolvedValue([]);
  const block = vi.spyOn(rpc, "getBlock");
  const first: PoolEvent = {
    event: "Payout",
    block: 7,
    tx,
    index: 0,
    recipient: address(22),
    relayer: executor,
    positionId: idle.id,
    assets: "300",
    shares: "300",
    fee: "3",
  };
  const next = {
    ...head,
    number: 8,
    hash: h32(66),
    timestamp: head.timestamp + 86400,
  };
  const signal = new AbortController().signal;
  try {
    sync.mockResolvedValue(new PoolView(head, [first]));
    block.mockResolvedValue(head as Block);
    const old = await readHistory(config, "maker", signal);
    expect(old.payouts.map((p) => p.amount)).toEqual([3n]);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(logs).toHaveBeenCalledWith({
      address: [
        seal.rfqAdapter,
        seal.depositAdapter,
        seal.depositAddressFactory,
      ],
      fromBlock: 1,
      toBlock: 7,
    });

    logs.mockClear();
    sync.mockResolvedValue(
      new PoolView(next, [
        first,
        { ...first, block: 8, tx: h32(14), fee: "4" },
      ]),
    );
    block.mockImplementation(async (n) => (n === 7 ? head : next) as Block);
    const combined = await readHistory(config, "maker", signal, old);
    expect(combined.payouts.map((p) => p.amount)).toEqual([3n, 4n]);
    expect([...combined.days.values()]).toEqual([5, 6]);
    expect(logs).toHaveBeenCalledWith(
      expect.objectContaining({ fromBlock: 8, toBlock: 8 }),
    );
    logs.mockClear();
    expect(
      (await readHistory(config, "maker", signal, combined)).payouts,
    ).toEqual(combined.payouts);
    expect(logs).not.toHaveBeenCalled();

    const replaced = { ...next, hash: h32(67) };
    sync.mockResolvedValue(
      new PoolView(replaced, [{ ...first, block: 8, fee: "9" }]),
    );
    block.mockResolvedValue(replaced as Block);
    const fresh = await readHistory(config, "maker", signal, combined);
    expect(fresh.payouts.map((p) => p.amount)).toEqual([9n]);
    expect(fresh.days.has(7)).toBe(false);
    expect(logs).toHaveBeenCalledWith(
      expect.objectContaining({ fromBlock: 1, toBlock: 8 }),
    );
    block.mockResolvedValue(next as Block);
    await expect(readHistory(config, "maker", signal)).rejects.toThrow(
      "Chain changed",
    );
  } finally {
    logs.mockRestore();
    block.mockRestore();
    sync.mockRestore();
    rpc.destroy();
  }
});

describe("export-fees", () => {
  const row = {
    position: idle.id,
    shares: "9007199254740993",
    blind: [1, 2, 3, 4, 5, 6, 7],
  };
  const file = {
    chainId: seal.chainId,
    pool: POOL,
    executor,
    exportedAt: 1700000000000,
    feePublicKey: h32(1),
    notes: [row, row],
  };
  it("matches only settled fee outputs and does not count duplicates or a subsequent spend", async () => {
    const helpers = await loadNodeProver();
    const words = createRootPhrase();
    const feePublicKey = helpers.accountPk(words);
    const ledger = readFeeLedger(
      JSON.stringify({ ...file, feePublicKey }),
      seal,
      executor,
      helpers,
    );
    expect(ledger.notes.size).toBe(1);
    const cm = helpers.noteCommitment(
      idle.id,
      row.shares,
      helpers.precommitment(feePublicKey, row.blind),
    );
    const event = action(1, 0, h32(22), cm);
    const history: History = {
      view: new PoolView(head, [event]),
      payouts: [],
      settlements: [],
      days: new Map([[7, 5]]),
    };
    expect(earnedFees(history, executor, ledger)).toEqual({
      fees: [],
      unmatched: 1,
    });
    const paid = action(2, 3, h32(23), h32(25));
    paid.cm[2] = cm;
    const spent = helpers.nullifier(
      helpers.depositNote(words, CHAIN_ID, POOL).sk,
      cm,
      5,
      helpers.scope(CHAIN_ID, POOL),
    );
    history.view = new PoolView(head, [
      event,
      paid,
      action(3, 6, spent, h32(27)),
    ]);
    expect(earnedFees(history, executor, ledger)).toEqual({
      fees: [
        {
          position: idle.id,
          block: 7,
          source: "note",
          amount: 9007199254740993n,
        },
      ],
      unmatched: 0,
    });
    expect(earnedFees(history, address(6), ledger).fees).toEqual([]);
    expect(earnedFees(history, executor).fees).toEqual([]);
    const second = action(4, 9, h32(28), h32(29));
    second.cm[2] = cm;
    history.view = new PoolView(head, [...history.view.logs, second]);
    expect(earnedFees(history, executor, ledger).fees).toHaveLength(2);
  });
  it("rejects another executor or pool and malformed or legacy exports", async () => {
    const helpers = await loadNodeProver();
    const parse = (changes: object) =>
      readFeeLedger(
        JSON.stringify({ ...file, ...changes }),
        seal,
        executor,
        helpers,
      );
    expect(() => parse({ executor: address(77) })).toThrow(WrongExecutor);
    expect(() => parse({ chainId: 1 })).toThrow(WrongDeployment);
    expect(() => parse({ pool: address(88) })).toThrow(WrongDeployment);
    expect(() => parse({ feePublicKey: undefined })).toThrow();
    for (const changes of [
      { position: h32(44) },
      { shares: "-1" },
      { shares: String(1n << 128n) },
      { blind: [1, 2] },
      { blind: [0, 0, 0, 0, 0, 0, 2130706433] },
    ])
      expect(() => parse({ notes: [{ ...row, ...changes }] })).toThrow();
  });
});

it("keeps Aave shares separate from token fees and preserves whole units across date windows", () => {
  const lines = feeSeries(
    [
      { block: 1, position: idle.id, amount: 10n, source: "note" },
      { block: 2, position: aave.id, amount: 20n, source: "public" },
      { block: 3, position: idle.id, amount: 30n, source: "public" },
      { block: 3, position: aave.id, amount: 40n, source: "note" },
    ],
    new Map([
      [1, 10],
      [2, 53],
      [3, 60],
    ]),
    seal.positions,
  );
  expect(lines.size).toBe(2);
  expect(lines.get(aave.id)?.shares).toBe(true);
  expect(lines.get(aave.id)?.days.get(60)?.note).toBe(40n);
  const days = lines.get(idle.token)!.days;
  const time = 60 * 86400 + 86399;
  expect(feeBuckets(days, time, 1)).toEqual([
    { start: 60, end: 60, payouts: 30n, notes: 0n, amount: 30n },
  ]);
  expect(feeBuckets(days, time, { day: 10 })[0].amount).toBe(10n);
  expect(feeBuckets(days, time + 1, 1)[0].amount).toBe(0n);
  const week = feeBuckets(days, time, 7);
  expect(week.map((b) => b.amount)).toEqual([0n, 0n, 0n, 0n, 0n, 0n, 30n]);
  expect(
    feeBuckets(days, time, 30).reduce((sum, b) => sum + b.amount, 0n),
  ).toBe(50n);
  const all = feeBuckets(days, time, "all");
  expect(all.length).toBeLessThanOrEqual(30);
  expect(all.reduce((sum, b) => sum + b.amount, 0n)).toBe(60n);
  expect(all[0].start).toBe(10);
  expect(all.at(-1)?.end).toBe(60);
});

it("shows only settled maker legs and deducts change from the payment, including after the credit is spent", () => {
  const state = emptyPositionWalletState(CHAIN_ID, POOL);
  const maker = action(1, 0, h32(1), h32(2));
  const taker = action(2, 3, h32(3), h32(4));
  const event = {
    block: 7,
    index: 3,
    tx,
    tradeHash: h32(42),
    makerNote: taker.cm[0],
    takerNote: maker.cm[0],
  };
  const history = {
    view: new PoolView(head, [maker, taker]),
    payouts: [],
    settlements: [event],
    days: new Map([[7, 5]]),
  };
  state.legs.push({
    tradeHash: event.tradeHash,
    receives: event.makerNote,
    nullifiers: [h32(1)],
    deadline: 1,
  });
  const input = {
    index: 10,
    position: idle.id,
    nf: h32(1),
    cm: h32(15),
    shares: 100n,
    spent: true,
    kind: "note" as const,
  };
  const change = {
    ...input,
    index: 1,
    nf: h32(6),
    cm: maker.cm[1],
    shares: 30n,
    spent: false,
  };
  const credit = {
    ...input,
    index: 3,
    position: aave.id,
    nf: h32(7),
    cm: taker.cm[0],
    shares: 90n,
  };
  state.legs.push({
    tradeHash: h32(44),
    receives: h32(12),
    nullifiers: [change.nf],
    deadline: head.timestamp + 1,
  });
  const notes = [input, change, credit];
  const activity = makerActivity(history, state, notes);
  expect(activity.fills).toEqual([
    {
      tx,
      index: 3,
      block: 7,
      day: 5,
      paid: { position: idle.id, shares: 70n },
      received: { position: aave.id, shares: 90n },
    },
  ]);
  expect(activity.balances).toEqual(
    new Map([[idle.id, { shares: 30n, reserved: 30n }]]),
  );
  expect(activity.incomplete).toBe(false);
  expect(makerActivity(history, state, [input, change])).toMatchObject({
    fills: [],
    incomplete: true,
  });
  expect(
    makerActivity(history, state, [{ ...input, nf: h32(3) }]),
  ).toMatchObject({ fills: [], incomplete: false });
  expect(
    makerActivity({ ...history, settlements: [] }, state, notes).fills,
  ).toEqual([]);
  state.legs[1].deadline = 1;
  expect(
    makerActivity(history, state, notes).balances.get(idle.id)?.reserved,
  ).toBe(0n);
  state.intents.push({
    nullifiers: [change.nf],
    expiresAt: head.timestamp + 1,
    cancelled: "pending",
  } as (typeof state.intents)[number]);
  expect(
    makerActivity(history, state, notes).balances.get(idle.id)?.reserved,
  ).toBe(30n);
});

describe("public pool stats", () => {
  const deposit: PoolEvent = {
    event: "Deposit",
    block: 1,
    tx: h32(10),
    index: 0,
    positionId: idle.id,
    amount: "9007199254740993",
    shares: "9007199254740993",
    cm: h32(11),
    leaf: 0,
    hint: ZeroHash,
  };
  const payout: PoolEvent = {
    event: "Payout",
    block: 7,
    tx,
    index: 3,
    positionId: aave.id,
    shares: "5000000000000",
    assets: "5050000",
    recipient: address(10),
    relayer: executor,
    fee: "50000",
  };
  const history = (logs: PoolEvent[]): History => ({
    view: new PoolView({ ...head, timestamp: 45 * 86400 }, logs),
    days: new Map([
      [1, 1],
      [7, 45],
    ]),
    payouts: [],
    settlements: [],
  });

  it("sums asset amounts across idle and Aave, including withdrawal fees and excluding internal moves", () => {
    const convertAdapter = address(123);
    const h = history([
      deposit,
      {
        ...deposit,
        block: 7,
        tx,
        index: 1,
        positionId: aave.id,
        leaf: 1,
        amount: "6000000",
        shares: "6000000000000",
        cm: h32(12),
      },
      action(2, 2, h32(13), h32(14)),
      payout,
      action(4, 5, h32(15), h32(16)),
      { ...payout, index: 5, recipient: convertAdapter },
      {
        ...deposit,
        block: 7,
        tx,
        index: 6,
        leaf: 8,
        amount: "5000000",
        shares: "5000000",
        cm: h32(17),
      },
    ]);
    const deployment = { ...seal, convertAdapter };
    const all = poolStats(deployment, h, "all");
    expect(all.total.deposits).toEqual(new Map([["USDC", 9007199260740993n]]));
    expect(all.total.withdrawals).toEqual(new Map([["USDC", 5050000n]]));
    expect(all.total.transactions).toBe(2);
    expect(all.total.actions).toBe(1);
    expect(all.buckets.reduce((sum, b) => sum + volumeOf(b, "USDC"), 0n)).toBe(
      volumeOf(all.total, "USDC"),
    );
    const week = poolStats(deployment, h, 7);
    const today = poolStats(deployment, h, 1);
    expect(today.buckets).toHaveLength(1);
    expect(volumeOf(today.total, "USDC")).toBe(11050000n);
    const earlier = poolStats(deployment, h, { day: all.buckets[0].start });
    expect(earlier.total.transactions).toBe(1);
    expect(earlier.total.withdrawals.size).toBe(0);
    expect(week.total.deposits.get("USDC")).toBe(6000000n);
    expect(week.total.transactions).toBe(1);
    expect(week.buckets.map((b) => volumeOf(b, "USDC"))).toEqual([
      0n,
      0n,
      0n,
      0n,
      0n,
      0n,
      11050000n,
    ]);
    expect(
      poolStats({ ...deployment, positions: [idle] }, h, 30).unlisted,
    ).toBe(true);
  });

  it("counts two private legs for a settled RFQ, one consolidation and a fee-only action without adding volume", () => {
    const maker = action(0, 0, h32(31), h32(32));
    const taker = action(1, 3, h32(33), h32(34));
    const h = history([
      maker,
      taker,
      { ...action(3, 6, h32(35), h32(36)), tx: h32(42) },
      { ...payout, tx: h32(42), index: 4, fee: payout.assets },
      {
        event: "Consolidate",
        tx: h32(42),
        index: 5,
        block: 7,
        nf: [h32(43)],
        cm: h32(44),
        leaf: 9,
        hint: ZeroHash,
        memoHash: ZeroHash,
      },
    ]);
    h.settlements.push({
      tx,
      index: 2,
      block: 7,
      tradeHash: h32(40),
      makerNote: taker.cm[0],
      takerNote: maker.cm[0],
    });
    const { total, buckets } = poolStats(seal, h, "all");
    expect(total).toEqual({
      actions: 4,
      transactions: 2,
      fills: 1,
      deposits: new Map(),
      withdrawals: new Map(),
    });
    expect(buckets.at(-1)?.actions).toBe(4);
    expect(poolStats(seal, history([]), 7).total.transactions).toBe(0);
  });

  it("uses current vault balances including yield and withholds incomplete USD totals", () => {
    const positions = [
      { symbol: "USDC", assets: 1000000n },
      { symbol: "USDC", assets: 5050000n },
      { symbol: "WETH", assets: 0n },
    ];
    const at = Date.now();
    const snapshot: Snapshot = {
      at,
      fees: undefined,
      balances: poolBalances(positions),
      prices: { USDC: { usd: 1, updatedAt: at } },
    };
    const value = (balances: Snapshot["balances"]) =>
      dollars(deployment.tokens, balances, snapshot);
    expect(value(snapshot.balances)).toBe(6.05);
    expect(value(new Map())).toBe(0);
    expect(
      value(poolBalances([...positions, { symbol: "WETH", assets: 1n }])),
    ).toBeUndefined();
    expect(
      value(poolBalances([{ symbol: "USDC" }, ...positions])),
    ).toBeUndefined();
    expect(
      value(poolBalances([...positions, { symbol: "USDC" }])),
    ).toBeUndefined();
    snapshot.at += 7 * 86400000;
    expect(value(snapshot.balances)).toBeUndefined();
  });
});
