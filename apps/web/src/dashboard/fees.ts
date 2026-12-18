import type { PoolPosition, StarkHelpers } from "@seal-pool/sdk/stark";
import { isHexString } from "ethers";
import type { SealPoolDeployment } from "../types";
import type { Fee, History } from "./history";
import { dateBuckets, type Range } from "./ranges";

export interface FeeLedger {
  exportedAt: number;
  executor: string;
  notes: Map<string, Pick<Fee, "position" | "amount">>;
}

export class WrongDeployment extends Error {}
export class WrongExecutor extends Error {}

/** The private export-fees file. Rebuild commitments here, then discard the
 * openings. The maker account and the fee account have different keys. */
export function readFeeLedger(
  text: string,
  seal: SealPoolDeployment,
  executor: string,
  helpers: Pick<StarkHelpers, "precommitment" | "noteCommitment">,
): FeeLedger {
  const file = JSON.parse(text);
  if (
    !isHexString(file?.pool, 20) ||
    !isHexString(file.executor, 20) ||
    !isHexString(file.feePublicKey, 32) ||
    !Number.isSafeInteger(file.exportedAt) ||
    !Number.isFinite(new Date(file.exportedAt).getTime()) ||
    !Array.isArray(file.notes)
  )
    throw new Error("Invalid fee export");
  if (
    file.chainId !== seal.chainId ||
    file.pool.toLowerCase() !== seal.pool.toLowerCase()
  )
    throw new WrongDeployment();
  if (file.executor.toLowerCase() !== executor.toLowerCase())
    throw new WrongExecutor();

  const positions = new Set(seal.positions.map((p) => p.id.toLowerCase()));
  const notes: FeeLedger["notes"] = new Map();
  for (const row of file.notes) {
    if (
      !isHexString(row?.position, 32) ||
      !positions.has(row.position.toLowerCase()) ||
      typeof row.shares !== "string" ||
      !/^[1-9][0-9]{0,38}$/.test(row.shares) ||
      BigInt(row.shares) >= 1n << 128n ||
      !Array.isArray(row.blind) ||
      row.blind.length !== 7 ||
      !row.blind.every(
        (v: number) => Number.isInteger(v) && v >= 0 && v < 2_130_706_433,
      )
    )
      throw new Error("Invalid fee note");
    const position = row.position.toLowerCase();
    const pre = helpers.precommitment(file.feePublicKey, row.blind);
    const cm = helpers.noteCommitment(position, row.shares, pre).toLowerCase();
    notes.set(cm, { position, amount: BigInt(row.shares) });
  }
  return {
    notes,
    executor: executor.toLowerCase(),
    exportedAt: file.exportedAt,
  };
}

/** Each settled output 2 is a separate leaf, even for identical commitments.
 * Claims and subsequent spends never reduce cumulative earnings. */
export function earnedFees(
  history: History,
  executor: string,
  ledger?: FeeLedger,
) {
  const fees: Fee[] = history.payouts.filter(
    (p) => p.executor === executor.toLowerCase(),
  );
  const notes =
    ledger?.executor === executor.toLowerCase() ? ledger.notes : undefined;
  const unmatched = new Set(notes?.keys());
  if (notes?.size) {
    for (const log of history.view.logs) {
      if (log.event !== "Transact") continue;
      const note = notes.get(log.cm[2]);
      if (!note) continue;
      fees.push({ ...note, block: log.block, source: "note" });
      unmatched.delete(log.cm[2]);
    }
  }
  return { fees, unmatched: unmatched.size };
}

type DailyFees = { public: bigint; note: bigint };

export interface Series {
  position: PoolPosition;
  shares: boolean;
  days: Map<number, DailyFees>;
}

/** Idle shares are base units. Never add Aave shares to underlying
 * amounts or apply today's exchange rate to historical fees. */
export function feeSeries(
  fees: Fee[],
  days: Map<number, number>,
  positions: PoolPosition[],
) {
  const byId = new Map(positions.map((p) => [p.id.toLowerCase(), p]));
  const series = new Map<string, Series>();
  for (const fee of fees) {
    const position = byId.get(fee.position);
    const day = days.get(fee.block);
    if (!position || day === undefined) continue;
    const shares = fee.source === "note" && position.mode === "aave";
    const key = shares ? position.id : position.token.toLowerCase();
    let line = series.get(key);
    if (!line) {
      line = { position, shares, days: new Map() };
      series.set(key, line);
    }
    const daily = line.days.get(day) ?? { public: 0n, note: 0n };
    daily[fee.source] += fee.amount;
    line.days.set(day, daily);
  }
  return series;
}

export function feeBuckets(
  days: Map<number, DailyFees>,
  time: number,
  range: Range,
) {
  return dateBuckets(days.keys(), time, range).map(({ start, end }) => {
    let payouts = 0n;
    let notes = 0n;
    for (let day = start; day <= end; day++) {
      payouts += days.get(day)?.public ?? 0n;
      notes += days.get(day)?.note ?? 0n;
    }
    return { start, end, payouts, notes, amount: payouts + notes };
  });
}
