import { rootSeed, rootKey, ROOT_LABELS } from "@seal-pool/sdk";
import {
  PositionWallet,
  reservedByInFlight,
  type HeldNote,
  type PoolEvent,
  type PositionWalletState,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { importVaultKey } from "../account-file";
import { readAccountFile } from "../private-account";
import { accountRpc } from "../rpc";
import { loadHelpers } from "../stark-prover";
import type { Config } from "../types";
import { convertToAssets, vaultTotals } from "../vault-math";
import { WrongDeployment } from "./fees";
import type { History } from "./history";

type Note = Pick<
  HeldNote,
  "position" | "shares" | "nf" | "cm" | "index" | "spent" | "kind"
>;
type Amount = { position: string; shares: bigint };
type Fill = {
  tx: string;
  index: number;
  block: number;
  day: number;
  paid: Amount;
  received: Amount;
};
type Transact = Extract<PoolEvent, { event: "Transact" }>;

/**
 * RfqAdapter.settle executes the maker's leg first. Its output 0 pays
 * takerNote and the next leg pays makerNote. A saved reservation alone
 * proves nothing. Require the matching settlement and both pool events.
 */
export function makerActivity(
  history: History,
  state: PositionWalletState,
  notes: readonly Note[],
) {
  const { view, settlements, days } = history;
  const reserved = reservedByInFlight(state.inFlight, BigInt(view.time));
  for (const leg of state.legs)
    if (leg.deadline >= view.time)
      leg.nullifiers.forEach((nf) => reserved.add(nf));
  for (const order of state.intents)
    if (!order.cancelled && order.expiresAt >= view.time)
      order.nullifiers.forEach((nf) => reserved.add(nf));

  const balances = new Map<string, { shares: bigint; reserved: bigint }>();
  const byLeaf = new Map<number, Note>();
  const byNf = new Map<string, Note>();
  for (const note of notes) {
    if (note.kind !== "note") continue;
    byLeaf.set(note.index, note);
    byNf.set(note.nf, note);
    if (note.spent || !note.shares) continue;
    const balance = balances.get(note.position) ?? { shares: 0n, reserved: 0n };
    balance.shares += note.shares;
    if (reserved.has(note.nf)) balance.reserved += note.shares;
    balances.set(note.position, balance);
  }

  const actions = new Map<string, Transact[]>();
  for (const log of view.logs) {
    if (log.event !== "Transact") continue;
    const group = actions.get(log.tx) ?? [];
    group.push(log);
    actions.set(log.tx, group);
  }
  const legs = new Map(state.legs.map((leg) => [leg.tradeHash, leg]));
  const fills: Fill[] = [];
  let incomplete = false;
  for (const event of settlements) {
    const { tx, block, makerNote, takerNote } = event;
    const pair = actions
      .get(tx)
      ?.filter((l) => l.block === block && l.index < event.index);
    const maker = pair?.at(-2);
    const taker = pair?.at(-1);
    if (
      !maker ||
      !taker ||
      maker.cm[0] !== takerNote ||
      taker.cm[0] !== makerNote
    )
      continue;
    const inputs = maker.nf.flatMap((nf) => byNf.get(nf) ?? []);
    if (!inputs.length) continue; // Another maker's fill, including trades we took.
    const leg = legs.get(event.tradeHash);
    const credit = byLeaf.get(taker.firstIndex);
    const change = byLeaf.get(maker.firstIndex + 1);
    const position = inputs[0].position;
    if (
      !leg ||
      (leg.receives && leg.receives !== makerNote) ||
      !credit ||
      credit.cm !== makerNote ||
      inputs.length !== leg.nullifiers.length ||
      !inputs.every(
        (n) =>
          n.spent && n.position === position && leg.nullifiers.includes(n.nf),
      ) ||
      (change && (change.position !== position || change.cm !== maker.cm[1]))
    ) {
      incomplete = true;
      continue;
    }
    const paid =
      inputs.reduce((sum, n) => sum + n.shares, 0n) - (change?.shares ?? 0n);
    if (paid <= 0n) {
      incomplete = true;
      continue;
    }
    fills.push({
      tx,
      index: event.index,
      block,
      day: days.get(block)!,
      paid: { position, shares: paid },
      received: { position: credit.position, shares: credit.shares },
    });
  }
  return { balances, fills: fills.reverse(), incomplete };
}

/** Open a standard SEAL export without creating, unlocking or saving a wallet on
 * this device. Only the display data survives this read, never a wallet or key. */
export async function openMaker(
  config: Config,
  history: History,
  file: string,
  words: string,
) {
  const seal = config.sealPool!;
  const seed = rootSeed(words);
  const raw = rootKey(seed, ROOT_LABELS.vault);
  seed.fill(0);
  const key = await importVaultKey(raw).finally(() => raw.fill(0));
  const { document } = await readAccountFile(file, key);
  const entry = document.pools.find(
    (p) =>
      p.chainId === String(config.chainId) &&
      p.pool === seal.pool.toLowerCase(),
  );
  if (!entry) throw new WrongDeployment();
  if (!Number.isFinite(new Date(document.exportedAt).getTime()))
    throw new Error("Invalid export time");
  const rpc = accountRpc(config);
  const readOnly = async (): Promise<never> => {
    throw new Error("Read only");
  };
  const wallet = new PositionWallet({
    chainId: BigInt(config.chainId),
    pool: seal.pool,
    deploymentBlock: seal.deploymentBlock,
    positions: seal.positions,
    state: entry.state,
    rpc,
    words,
    helpers: (await loadHelpers()) as unknown as StarkHelpers,
    prove: readOnly,
    save: readOnly,
  });
  const { view } = history;
  const activity = makerActivity(history, wallet.state, wallet.notes(view));
  return {
    ...activity,
    pk: wallet.pk,
    exportedAt: document.exportedAt,
    block: view.head.number,
    time: view.time,
  };
}
export type Maker = Awaited<ReturnType<typeof openMaker>>;

/** Value balances with public totals from the same block for *every* Aave
 * position. If a rate is unavailable the dashboard still shows exact shares. */
export async function makerRates(config: Config, block: number) {
  const seal = config.sealPool!;
  const source = { provider: accountRpc(config), pool: seal.pool };
  const rates = new Map<string, Awaited<ReturnType<typeof vaultTotals>>>();
  await Promise.all(
    seal.positions
      .filter((p) => p.mode === "aave")
      .map(async (p) => {
        const totals = await vaultTotals(source, p.id, block).catch(
          () => undefined,
        );
        if (totals) rates.set(p.id.toLowerCase(), totals);
      }),
  );
  return rates;
}
export type Rates = Awaited<ReturnType<typeof makerRates>>;
export function assetUnits(rates: Rates, position: string, shares: bigint) {
  const totals = rates.get(position);
  return totals && convertToAssets(totals, shares);
}
