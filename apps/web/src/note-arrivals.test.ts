import { decodePoolLog, SEAL_POOL } from "@seal-pool/sdk/stark";
import { describe, expect, it } from "vitest";
import { toBeHex, ZeroAddress, ZeroHash, type Log } from "ethers";
import { accountInflows, noteArrivals } from "./note-arrivals";
import { withdrawGuidance, type PoolEvent } from "./shield-guidance";
import type { Activity } from "./types";

const USDT = `0x${"0d".repeat(32)}`;
const USDC = `0x${"0c".repeat(32)}`;
const DAI = `0x${"da".repeat(32)}`;
const positions = [
  { id: USDT, symbol: "USDT" },
  { id: USDC, symbol: "USDC" },
  { id: DAI, symbol: "DAI" },
];
const ME = `0x${"aa".repeat(20)}`;
const INTENTS = `0x${"1e".repeat(20)}`;
const ADAPTER = `0x${"3a".repeat(20)}`;
const hint = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const hash = (n: number) => `0x${(0x1000 + n).toString(16).padStart(64, "0")}`;
let index = 0;
const log = (tx: number, encoded: { data: string; topics: string[] }) =>
  decodePoolLog({
    ...encoded,
    transactionHash: hash(tx),
    blockNumber: tx,
    index: index++,
  } as unknown as Log)!;
/** One append, oldest first as the account's sync keeps them. */
const leaves = (tx: number, list: bigint[]) =>
  log(
    tx,
    SEAL_POOL.encodeEventLog("Transact", [
      ZeroHash,
      ZeroHash,
      ...[0, 1, 2].map((i) => toBeHex(list[i] ?? 0n, 32)),
      index,
      ZeroHash,
      ZeroHash,
    ]),
  );
const deposited = (
  tx: number,
  by: string,
  asset: string,
  cm: bigint,
  recovery: string,
) => [
  ...(by === ME
    ? []
    : [
        log(
          tx,
          SEAL_POOL.encodeEventLog("Payout", [1, 1, 1, by, ZeroAddress, 0]),
        ),
      ]),
  log(
    tx,
    SEAL_POOL.encodeEventLog("Deposit", [
      asset,
      toBeHex(cm, 32),
      index,
      1n,
      1n,
      recovery,
    ]),
  ),
];
const record = (fields: Partial<Activity>) =>
  ({
    id: "x",
    kind: "swap",
    token: "USDT",
    txHash: "",
    ...fields,
  }) as Activity;

describe("when funds last came into the account", () => {
  // 1: a USDT deposit. 2: someone's USDC payment to it. 3: a market swap of USDT into DAI, filled
  // by a solver. 4: its own swap's change, a split and a combine: USDT and USDC re-noted.
  const logs = [
    ...deposited(1, ME, USDT, 11n, hint(1)),
    leaves(2, [21n, 22n]),
    ...deposited(3, INTENTS, DAI, 31n, hint(3)),
    leaves(4, [41n, 42n, 43n]),
  ];
  const credits = [{ recoveryHash: hint(1) }, { recoveryHash: hint(3) }];
  const inflows = (
    more: Parameters<typeof accountInflows>[0] = { positions },
  ) =>
    accountInflows({
      credits,
      intents: INTENTS,
      adapters: [INTENTS, ADAPTER],
      ...more,
      positions,
    });

  it("a swap's change, a split or a combine never counts: they bring nothing in", () => {
    const held = [41n, 42n, 43n].map((leaf, i) => ({
      kind: 1,
      note: { asset: BigInt([USDT, USDC, USDT][i]) },
      proof: { leaf },
    }));
    expect(
      noteArrivals(logs, inflows({ positions, spendable: held }), positions),
    ).toEqual({
      USDT: { transaction: hash(1), kind: "deposit" },
      DAI: { transaction: hash(3), kind: "buy" },
    });
  });

  it("a received payment counts, among other notes of its transaction", () => {
    const arrivals = noteArrivals(
      logs,
      inflows({
        positions,
        activity: [
          record({ id: "arrival:22", kind: "receive", token: "USDC" }),
          // A move between its own addresses brings nothing in.
          record({ id: "move:42", kind: "receive", token: "USDC" }),
        ],
      }),
      positions,
    );
    expect(arrivals.USDC).toEqual({ transaction: hash(2), kind: "payment" });
    // So does one held unclaimed.
    expect(
      noteArrivals(
        logs,
        inflows({
          positions,
          spendable: [
            { kind: 2, note: { asset: BigInt(USDC) }, proof: { leaf: 21n } },
          ],
        }),
        positions,
      ).USDC,
    ).toEqual({ transaction: hash(2), kind: "payment" });
  });

  it("a buy counts: an order's fill, or what a private-quote trade's counterparty paid", () => {
    expect(noteArrivals(logs, inflows(), positions).DAI).toEqual({
      transaction: hash(3),
      kind: "buy",
    });
    const trade = [...logs, leaves(5, [51n, 52n])];
    expect(
      noteArrivals(
        trade,
        inflows({
          positions,
          legs: [{ receives: { position: USDT, commitment: 52n } }],
        }),
        positions,
      ).USDT,
    ).toEqual({ transaction: hash(5), kind: "buy" });
  });

  it("takes the latest inflow of each asset, and leaves out what it can't place", () => {
    // A later deposit of USDT, recorded by the account, over the earlier one.
    const later = [
      ...logs,
      log(
        6,
        SEAL_POOL.encodeEventLog("Payout", [USDT, 1n, 1n, ME, ZeroAddress, 0n]),
      ),
    ];
    expect(
      noteArrivals(
        later,
        inflows({
          positions,
          activity: [
            record({ kind: "deposit", token: "USDT", txHash: hash(6) }),
          ],
        }),
        positions,
      ).USDT,
    ).toEqual({ transaction: hash(6), kind: "deposit" });
    // An adapter's credit moves the account's own funds back; unknown hints are others'.
    const credited = [
      ...deposited(7, ADAPTER, USDC, 71n, hint(7)),
      ...deposited(8, ME, USDC, 81n, hint(8)),
    ];
    expect(
      noteArrivals(
        credited,
        accountInflows({
          positions,
          credits: [{ recoveryHash: hint(7) }],
          adapters: [ADAPTER],
        }),
        positions,
      ),
    ).toEqual({});
    expect(noteArrivals([], inflows(), positions)).toEqual({});
  });
});

describe("the withdrawal timing's anchor", () => {
  const HOUR = 3_600_000;
  const now = 100 * HOUR;
  const event = (fields: Partial<PoolEvent>): PoolEvent => ({
    id: fields.transaction ?? "e",
    kind: "action",
    time: now,
    ...fields,
  });
  const pool = [
    event({
      kind: "deposit",
      symbol: "USDT",
      mine: true,
      transaction: hash(1),
      time: now - 50 * HOUR,
    }),
    ...Array.from({ length: 30 }, (_, i) =>
      event({ id: `n${i}`, transaction: `n${i}`, time: now - (40 - i) * HOUR }),
    ),
    event({ transaction: hash(9), time: now - 60 * HOUR }),
    // The account's own swap, an hour ago: its change is a new USDT note.
    event({ transaction: hash(4), time: now - HOUR, mine: true }),
    event({ transaction: hash(5), time: now - 2 * HOUR }),
  ];
  const guidance = (
    arrival?: Parameters<typeof withdrawGuidance>[0]["arrival"],
  ) =>
    withdrawGuidance({
      events: pool,
      symbol: "USDT",
      balance: 100,
      now,
      arrival,
    });

  it("keeps counting from the deposit through the account's own swaps", () => {
    const counted = guidance({ transaction: hash(1), kind: "deposit" });
    expect(counted.from).toBe("deposit");
    expect(counted.hours).toBe(50);
    expect(counted.notes).toBe(31);
  });

  it("restarts at a later payment received or buy", () => {
    const bought = guidance({ transaction: hash(5), kind: "buy" });
    expect(bought.from).toBe("arrival");
    expect(bought.hours).toBe(2);
    expect(bought.notes).toBe(0);
    // An inflow older than the deposit leaves the deposit the anchor.
    expect(guidance({ transaction: hash(9), kind: "payment" }).from).toBe(
      "deposit",
    );
  });
});
