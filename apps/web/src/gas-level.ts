import { useContext, useEffect, useState } from "react";
import {
  gasStationRpcs,
  readEthereumFees,
  rpcCalls,
} from "./gas-station/gas-station";
import { GasLevelConfig } from "./gas-level-config";

/**
 * Whether Ethereum's gas is high: the price now against its rolling 24-hour median, read by the
 * browser from a mainnet RPC (the Gas page's: the app's own on mainnet, else the saved or public
 * one). Mainnet and Sepolia builds both read mainnet, the price relayed fees are quoted at.
 *
 * Each block's price is its base fee plus the recent median tip (`readEthereumFees`), so the
 * median is the median base fee plus that tip, and only base fees are kept: `eth_feeHistory`
 * without reward percentiles, at most `CHUNK` blocks a request, cached in localStorage so later
 * reads fetch only the new blocks. Nothing waits on it, and a failed read shows nothing.
 */
export interface GasLevel {
  /** What a transaction pays per gas now: the next base fee plus the recent median tip. */
  priceWei: bigint;
  /** The median base fee of the last 24 hours plus the same tip. */
  medianWei: bigint;
  /** Blocks in the median. */
  samples: number;
}

/** About 24 hours of 12-second blocks. */
export const WINDOW_BLOCKS = 7200;
/** About an hour: fewer blocks give no median. */
export const MIN_SAMPLES = 300;
/** The most blocks one `eth_feeHistory` asks for. */
export const CHUNK = 1024;
/** Gas counts as high above this share of its median: 120%. */
export const HIGH_GAS_PERCENT = 120n;
/** How long one reading is used before it is read again. */
const MAX_AGE = 60_000;
export const GAS_SAMPLES_KEY = "seal:gas-median:v1:1";

/** Mainnet base fees of the blocks `from` to `from + fees.length - 1`, in wei. */
export interface GasSamples {
  from: number;
  fees: number[];
}

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
/** The upper median of an even count, as the relayer takes the median tip. */
export function median(values: number[]) {
  if (!values.length) return;
  return sorted(values)[Math.floor(values.length / 2)];
}

/** `samples` cut to the window ending at `head`; none when nothing of it is left. */
export function windowed(
  samples: GasSamples | undefined,
  head: number,
): GasSamples | undefined {
  if (!samples?.fees.length) return;
  const first = Math.max(0, head - WINDOW_BLOCKS + 1);
  const to = samples.from + samples.fees.length - 1;
  if (to < first || samples.from > head) return;
  // An RPC a block or two behind the one that filled the cache: keep what it has seen.
  const drop = Math.max(0, first - samples.from);
  return {
    from: samples.from + drop,
    fees: samples.fees.slice(drop, head - samples.from + 1),
  };
}

/** The histories still to read as [newest block, block count]: new blocks, then older ones. */
export function wanted(samples: GasSamples | undefined, head: number) {
  const first = Math.max(0, head - WINDOW_BLOCKS + 1);
  const reads: [number, number][] = [];
  if (!samples?.fees.length) {
    for (let newest = head; newest >= first; newest -= CHUNK)
      reads.push([newest, Math.min(CHUNK, newest - first + 1)]);
    return reads;
  }
  // Oldest first after the cached blocks, and newest first before them, so each read touches
  // what is already held.
  const to = samples.from + samples.fees.length - 1;
  for (let start = to + 1; start <= head; start += CHUNK) {
    const newest = Math.min(head, start + CHUNK - 1);
    reads.push([newest, newest - start + 1]);
  }
  for (let newest = samples.from - 1; newest >= first; newest -= CHUNK)
    reads.push([newest, Math.min(CHUNK, newest - first + 1)]);
  return reads;
}

const quantity = (value: unknown) => {
  if (typeof value !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(value))
    throw new Error("Invalid fee history");
  return Number(BigInt(value));
};

/** An `eth_feeHistory` answer's blocks and base fees; it must end at `newest`. */
export function historyFees(history: unknown, newest: number): GasSamples {
  const { oldestBlock, baseFeePerGas } = (history ?? {}) as {
    oldestBlock?: unknown;
    baseFeePerGas?: unknown;
  };
  if (!Array.isArray(baseFeePerGas) || baseFeePerGas.length < 2)
    throw new Error("Invalid fee history");
  // The last entry is the base fee of the block after the newest.
  const fees = baseFeePerGas.slice(0, -1).map(quantity);
  const from = quantity(oldestBlock);
  if (from + fees.length - 1 !== newest)
    throw new Error("Fee history does not end at the block asked for");
  return { from, fees };
}

/** `older` and `newer` as one run of blocks, when they touch; else `newer` alone. */
export function joined(
  older: GasSamples | undefined,
  newer: GasSamples,
): GasSamples {
  if (!older) return newer;
  const olderTo = older.from + older.fees.length - 1;
  const newerTo = newer.from + newer.fees.length - 1;
  if (newer.from > olderTo + 1 || older.from > newerTo + 1) return newer;
  const from = Math.min(older.from, newer.from);
  const fees: number[] = [];
  for (let block = from; block <= Math.max(olderTo, newerTo); block++)
    fees.push(
      block >= newer.from && block <= newerTo
        ? newer.fees[block - newer.from]
        : older.fees[block - older.from],
    );
  return { from, fees };
}

/** The level from a price now, its tip and the window's base fees; none under an hour of them. */
export function gasLevel(
  price: bigint,
  tip: bigint,
  samples: GasSamples | undefined,
): GasLevel | undefined {
  const base = samples && median(samples.fees);
  if (!samples || base === undefined || samples.fees.length < MIN_SAMPLES)
    return;
  return {
    priceWei: price,
    medianWei: BigInt(base) + tip,
    samples: samples.fees.length,
  };
}

/** A gwei amount to two significant digits, whole from 10 gwei up: "12", "9.1", "0.42". */
export function gweiText(wei: bigint) {
  const gwei = Number(wei) / 1e9;
  return new Intl.NumberFormat(
    "en-US",
    gwei >= 10 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 2 },
  ).format(gwei);
}

/**
 * How far over its median gas is, when it is more than 20% over: the whole percent above it and
 * both prices in gwei. Undefined at or within 20%, or without a median.
 */
export function highGas(level?: GasLevel) {
  if (
    !level ||
    level.medianWei <= 0n ||
    level.priceWei * 100n <= level.medianWei * HIGH_GAS_PERCENT
  )
    return;
  return {
    percent: Number(
      ((level.priceWei - level.medianWei) * 100n) / level.medianWei,
    ),
    gwei: gweiText(level.priceWei),
    median: gweiText(level.medianWei),
  };
}

function saved(): GasSamples | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(GAS_SAMPLES_KEY) ?? "null");
    if (
      Number.isSafeInteger(value?.from) &&
      Array.isArray(value.fees) &&
      value.fees.length <= WINDOW_BLOCKS &&
      value.fees.every((fee: unknown) => Number.isSafeInteger(fee))
    )
      return { from: value.from, fees: value.fees };
  } catch {
    /* Read again from the RPC. */
  }
}
function save(samples: GasSamples) {
  try {
    localStorage.setItem(GAS_SAMPLES_KEY, JSON.stringify(samples));
  } catch {
    /* Kept for this page only. */
  }
}

type Fetch = typeof fetch;

/**
 * The level now from `url`: the price from one batched read, then the blocks the window lacks,
 * newest first. A read that fails stops the reading and keeps what came before it.
 */
export async function readGasLevel(
  url: string,
  fetcher: Fetch = fetch,
): Promise<GasLevel | undefined> {
  const { fees } = await readEthereumFees(url, { fetcher });
  let samples = windowed(saved(), fees.block);
  for (const [newest, count] of wanted(samples, fees.block)) {
    let read: GasSamples;
    try {
      const [answer] = await rpcCalls(
        url,
        [
          {
            method: "eth_feeHistory",
            params: [`0x${count.toString(16)}`, `0x${newest.toString(16)}`, []],
          },
        ],
        fetcher,
      );
      if (answer.error !== undefined) throw new Error("Fee history refused");
      read = historyFees(answer.result, newest);
    } catch {
      break;
    }
    samples = windowed(joined(samples, read), fees.block);
  }
  if (samples) save(samples);
  return gasLevel(fees.price, fees.priorityFee, samples);
}

const readings = new Map<string, { at: number; level?: GasLevel }>();
const pending = new Map<string, Promise<GasLevel | undefined>>();

/** `readGasLevel` at most once a minute per RPC; undefined when it fails. */
export function currentGasLevel(url: string, fetcher: Fetch = fetch) {
  const known = readings.get(url);
  if (known && Date.now() - known.at < MAX_AGE)
    return Promise.resolve(known.level);
  const running = pending.get(url);
  if (running) return running;
  const read = readGasLevel(url, fetcher)
    .catch(() => undefined)
    .then((level) => {
      readings.set(url, { at: Date.now(), level });
      return level;
    })
    .finally(() => pending.delete(url));
  pending.set(url, read);
  return read;
}

/** Forgets every reading, for tests. */
export function clearGasLevels() {
  readings.clear();
  pending.clear();
}

/**
 * The gas level while `enabled`, read again each minute. Undefined without a deployment, while it
 * is read, and when the RPC gives none.
 */
export function useGasLevel(enabled = true): GasLevel | undefined {
  const config = useContext(GasLevelConfig);
  const [level, setLevel] = useState<GasLevel>();
  const url = enabled && config ? gasStationRpcs(config).ethereum.url : "";
  useEffect(() => {
    setLevel(undefined);
    if (!url) return;
    let active = true;
    const refresh = () =>
      void currentGasLevel(url).then((next) => active && setLevel(next));
    refresh();
    const timer = setInterval(refresh, MAX_AGE);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [url]);
  return level;
}
