import { loadHelpers } from "./stark-prover";
import { en, say, t } from "../../shared/i18n/core";
import { assertWalletFork } from "./rpc";
import { checkDepositAddresses } from "./deposit-screening";
/**
 * Deposit to an address: the account's own deposit address (`SealDepositAddressFactory`) for a
 * position and fee schedule. Its keys derive from the 24 words, so every device shows the same
 * address with nothing shared between them: address 0 for a token, which takes deposit after
 * deposit, and for ETH the first address without code, because a swept address is a contract that
 * a transfer with a fixed 21,000 gas cannot pay. Every device still finds what any issued address
 * received, the further token addresses an earlier app gave included, by reading each position and
 * fee schedule through a bounded gap. The configured relayer, told of the address, sweeps it into
 * a private note once funds arrive; anyone else may too, and the owner from any wallet for gas
 * only.
 */
import {
  getAddress,
  getBytes,
  hexlify,
  isAddress,
  type Provider,
  type Signer,
} from "ethers";
import { formatTokenAmount, type AmountRounding } from "./token-amount";
import { relayRetryAfter, relayRetryDelay } from "./relay-queue";
import {
  admittedFetch,
  decodeDepositQuote,
  deriveDepositAddress,
  encodeDepositQuote,
  encodeDepositSweep,
  positionOf,
  recoverDepositAddress,
  type DepositAddress,
  type DepositAddressFees,
} from "@seal-pool/sdk";
import type { PoolPosition } from "./types";
import { phraseFromEntropy, rootKeysOf, type VaultKeys } from "./account-root";
import type { AccountVault, Config, Session } from "./types";

const STABLE = new Set(["USDC", "USDT", "DAI", "USDS", "PYUSD"]);
/** Fee terms are part of the deterministic address. */
export function exchangeDepositFees(
  position: Pick<PoolPosition, "symbol" | "decimals">,
): DepositAddressFees | undefined {
  const unit = 10n ** BigInt(position.decimals);
  if (STABLE.has(position.symbol)) return { maxFee: 3n * unit, maxFeeBps: 200 };
  if (["ETH", "WETH"].includes(position.symbol) && position.decimals >= 3)
    return { maxFee: unit / 1000n, maxFeeBps: 200 };
  return undefined;
}

type ExchangePosition = Pick<PoolPosition, "symbol" | "decimals" | "mode">;

export type ExchangeDepositGate =
  | { kind: "ready"; fees: DepositAddressFees }
  | { kind: "custody" }
  | { kind: "no-factory"; network: string }
  | { kind: "token"; token: string; takes: string[] };

export function exchangeDepositGate(
  config: Pick<Config, "chainName"> & {
    walletDeployment?: {
      depositAddresses?: string;
      positions: readonly ExchangePosition[];
    };
  },
  position: ExchangePosition,
): ExchangeDepositGate {
  if (!config.walletDeployment?.depositAddresses)
    return { kind: "no-factory", network: config.chainName };
  if (position.mode !== "idle") return { kind: "custody" };
  const fees = exchangeDepositFees(position);
  if (fees) return { kind: "ready", fees };
  const takes = [
    ...new Set(
      config.walletDeployment.positions
        .filter((p) => p.mode === "idle" && exchangeDepositFees(p))
        .map((p) => tokenName(p)),
    ),
  ];
  return { kind: "token", token: tokenName(position), takes };
}

/** The reason an exchange deposit is unavailable, as the screen says it. */
export function exchangeDepositGateText(
  gate: Exclude<ExchangeDepositGate, { fees: DepositAddressFees }>,
) {
  if (gate.kind === "custody")
    return t(
      "Deposit addresses require idle custody. To fund an Aave position, deposit directly from your wallet.",
    );
  if (gate.kind === "no-factory")
    return t(
      "Deposit addresses aren’t available on {network}: this deployment has no deposit-address contract.",
      { network: gate.network },
    );
  if (gate.takes.length === 1)
    return t("Choose {token} for a new deposit address on this network.", {
      token: gate.takes[0],
    });
  const list = gate.takes.length
    ? t("{list} or {last}", {
        list: gate.takes.slice(0, -1).join(", "),
        last: gate.takes.at(-1)!,
      })
    : "";
  return list
    ? t("Choose {list} for a new deposit address on this network.", { list })
    : t("Deposit addresses don’t take {token} on this deployment.", {
        token: gate.token,
      });
}

/** What the screen says about the fee: "up to 3 USDC, and at most 2% of the deposit". */
export function exchangeDepositFeeText(
  fees: DepositAddressFees,
  position: Pick<PoolPosition, "symbol" | "decimals">,
) {
  return t("up to {amount} {token}, and at most {percent}% of the deposit", {
    amount: tokenAmount(fees.maxFee, position, "up"),
    token: tokenName(position),
    percent: fees.maxFeeBps / 100,
  });
}
/** A position's token amount as every one shows (`token-amount.ts`), rounded `rounding`. */
export const tokenAmount = (
  value: bigint,
  position: Pick<PoolPosition, "symbol" | "decimals">,
  rounding: AmountRounding,
) => formatTokenAmount(value, position.decimals, position.symbol, rounding);
/** The sweep accepts the asset named by the position. */
export const tokenName = (position: Pick<PoolPosition, "symbol">) =>
  position.symbol;
/**
 * Whether the position's address is paid in ETH. Once swept it is a contract, which a transfer
 * with a fixed 21,000 gas (some exchanges, a contract's 2,300-gas stipend) cannot pay: the sender
 * keeps the ETH and the withdrawal fails. So an ETH address is shown only until its first sweep.
 * A token transfer never runs the address's code, so a token address is used again and again.
 */
export const takesEth = (position: Pick<PoolPosition, "symbol">) =>
  position.symbol === "ETH";

type Reader = Pick<Provider, "call" | "getCode">;

export interface DepositAddressState {
  /** The issuing factory is part of the address and must also handle its sweep. */
  factory: string;
  address: DepositAddress;
  /** What a sweep would take now: the position’s token balance, or native ETH for an ETH position. */
  amount: bigint;
  /** The largest fee a sweep of `amount` may pay. */
  cap: bigint;
  /** Swept at least once: the address has code. */
  deployed: boolean;
}

/** One address's state from the factory's `quote`, which also recomputes its address on chain. */
export async function readDepositAddress(
  read: Reader,
  factory: string,
  address: DepositAddress,
  blockTag?: number,
): Promise<DepositAddressState> {
  const [quoted, code] = await Promise.all([
    read.call({
      to: factory,
      data: encodeDepositQuote(address.terms),
      blockTag,
    }),
    read.getCode(address.address, blockTag),
  ]);
  const { account, amount, cap } = decodeDepositQuote(quoted);
  // The factory computes the address itself: a mismatch means this app and the deployment
  // disagree, and the address must not be shown.
  if (account !== getAddress(address.address))
    throw new Error(
      "This deposit address doesn’t match the deployment. Don’t send to it.",
    );
  return { factory, address, amount, cap, deployed: code !== "0x" };
}

/**
 * How far past the last used address a device reads. An address is used once it holds funds or has
 * code. A device reads addresses 0, 1, 2, … until this many in a row are unused, so the next ETH
 * address is never further than this past an address whose use is final.
 */
export const EXCHANGE_DEPOSIT_GAP = 5;
const MAX_INDEX = 0x7fffffff;

type AddressReader = (address: DepositAddress) => Promise<DepositAddressState>;
type FinalizedReader = (
  address: DepositAddress,
) => Promise<DepositAddressState | undefined>;
const used = (state: DepositAddressState | undefined) =>
  state !== undefined && (state.amount > 0n || state.deployed);

export interface FoundDepositAddress {
  /** The address to show, as the chain has it now. None while the next ETH address must wait for
   * an earlier sweep to finalize. */
  shown?: DepositAddressState;
  /** The most recent ETH address deployed before the one shown. */
  previous?: DepositAddress;
  /** The index shown: 0 for a token, and for ETH the one this browser moved to. */
  index: number;
  /** Every address read that holds funds a sweep would take, the one shown included. */
  waiting: DepositAddressState[];
}

/**
 * The address to show and the funds waiting at any address. Every device computes the same answer
 * from the words and the chain.
 */
export async function findExchangeDepositAddress(options: {
  derive: (index: number) => Promise<DepositAddress>;
  read: AddressReader;
  /** Ethereum: the same read at one finalized block. */
  readFinalized?: FinalizedReader;
  /** ETH: the index this browser last showed, which it never goes back from. */
  current?: number;
  /** ETH addresses with code cannot be offered again for a plain transfer. */
  rotate?: boolean;
  /** Look for the next ETH address after the user requests a new deposit. */
  advance?: boolean;
  /** A poll: read these indices and the one shown, not every address through the gap. */
  only?: readonly number[];
  /** Publishes the current address once verified, before scanning older addresses. */
  onShown?: (shown: DepositAddressState, index: number) => Promise<void>;
}): Promise<FoundDepositAddress> {
  const current = options.current ?? 0;
  const reads = new Map<number, Promise<DepositAddressState>>();
  const states = new Map<number, DepositAddressState>();
  const inspect = (index: number) => {
    let state = reads.get(index);
    if (!state) {
      state =
        index > MAX_INDEX
          ? Promise.reject(new Error("Deposit address index limit reached."))
          : options
              .derive(index)
              .then(options.read)
              .then((found) => {
                states.set(index, found);
                return found;
              });
      reads.set(index, state);
    }
    return state;
  };
  let scanned = false;
  /** Every address through the gap past the last used one: funds sent from another device, or to
   * an earlier address. Each window is read at once. */
  async function scan() {
    if (scanned) return;
    scanned = true;
    let from = 0;
    let to = Math.max(current, EXCHANGE_DEPOSIT_GAP - 1);
    while (from <= to) {
      const window = await Promise.all(
        Array.from({ length: to - from + 1 }, (_, i) => inspect(from + i)),
      );
      const last = window.filter(used).at(-1)?.address.index ?? -1;
      from = to + 1;
      to = Math.max(to, last + EXCHANGE_DEPOSIT_GAP);
    }
  }
  let index = current;
  if (
    options.rotate &&
    options.current === undefined &&
    (await inspect(0)).deployed
  ) {
    // An account opened on another device can resume the most recent address it used.
    await scan();
    index = [...states.values()].reduce(
      (latest, state) =>
        used(state) ? Math.max(latest, state.address.index) : latest,
      index,
    );
  }
  const selecting = index;
  if (options.rotate && options.advance)
    while ((await inspect(index)).deployed) index++;
  let shown: DepositAddressState | undefined = await inspect(index);
  if (index > selecting) {
    // A new index must stay within the gap of an address whose use is final, so that the words
    // alone still reach it, whatever a reorg takes back.
    await scan();
    const inUse = [...states.values()]
      .filter(used)
      .sort((a, b) => a.address.index - b.address.index);
    const final = options.readFinalized
      ? await Promise.all(inUse.map((s) => options.readFinalized!(s.address)))
      : inUse;
    let anchor = -1;
    inUse.forEach((state, at) => {
      if (
        state.address.index <= anchor + EXCHANGE_DEPOSIT_GAP &&
        used(final[at])
      )
        anchor = state.address.index;
    });
    if (index > anchor + EXCHANGE_DEPOSIT_GAP) {
      index = selecting;
      shown = undefined;
    }
  }
  if (shown) await options.onShown?.(shown, index);
  if (options.only) await Promise.all([...options.only, current].map(inspect));
  else await scan();
  const previous = options.rotate ? states.get(index - 1) : undefined;
  return {
    shown,
    previous: previous?.deployed ? previous.address : undefined,
    index,
    waiting: [...states.values()]
      .filter((state) => state.amount > 0n)
      .sort((a, b) => a.address.index - b.address.index),
  };
}

/** Only the current factory can issue an address. Both can hold earlier deposits. */
export function depositFactories(config: Config) {
  const current = config.walletDeployment?.depositAddresses;
  const previous = config.sealPool?.previousDepositAddressFactory;
  return current ? (previous ? [current, previous] : [current]) : [];
}

/** Derives the account's addresses for one position under its fee schedule. */
export async function exchangeDepositDeriver(
  config: Config,
  vault: Pick<AccountVault, "keys">,
  position: PoolPosition,
  fees: DepositAddressFees,
  purpose: "issue" | { recover: string },
) {
  const factory =
    purpose === "issue"
      ? config.walletDeployment?.depositAddresses
      : purpose.recover;
  if (!factory || !depositFactories(config).includes(factory))
    throw new Error("Deposit addresses aren’t available on this network.");
  const entropy = (vault.keys as VaultKeys).root;
  if (!(entropy instanceof Uint8Array))
    throw new Error(
      "This account has no recovery words. Create a new account to use this version of SEAL.",
    );
  const words = phraseFromEntropy(entropy);
  const [root, helpers] = await Promise.all([rootKeysOf(vault), loadHelpers()]);
  const derive =
    purpose === "issue" ? deriveDepositAddress : recoverDepositAddress;
  // Each address is derived once: a poll reads the same few again and again.
  const derived = new Map<number, DepositAddress>();
  return async (index: number): Promise<DepositAddress> => {
    let address = derived.get(index);
    if (!address) {
      address = derive({
        helpers,
        words,
        depositKey: root.depositAddressKey,
        recoveryKey: root.recoveryKey,
        chainId: BigInt(config.chainId),
        pool: config.pool,
        factory,
        position: position.id,
        index,
        fees,
      });
      derived.set(index, address);
    }
    return address;
  };
}

/** Sweeps the address from the user's own wallet, for no fee: the wallet pays only the gas. */
export async function sweepFromWallet(
  signer: Signer,
  config: Config,
  { factory, address }: DepositAddressState,
) {
  if (!depositFactories(config).includes(factory))
    throw new Error("Deposit addresses aren’t available on this network.");
  await checkDepositAddresses(address.address, await signer.getAddress());
  const network = await signer.provider?.getNetwork();
  if (network?.chainId !== BigInt(config.chainId))
    throw new Error(`Switch your wallet to ${config.chainName} to sweep.`);
  await assertWalletFork(config, signer.provider);
  const response = await signer.sendTransaction({
    to: factory,
    data: encodeDepositSweep(address.terms, 0n),
  });
  return response.wait();
}

/**
 * What this browser keeps of the account's deposit addresses, so the screen shows the address at
 * once: per position and fee schedule, the index it shows and the address the factory confirmed for
 * it. No terms and no key. The record is encrypted with the account's own key, like its saved
 * rates, so the browser profile shows neither which addresses are this account's nor how many it
 * was shown, and a record this account didn't write doesn't open. It is only a cache: without it
 * every device derives address 0 again, and reading through the gap still finds what a later
 * address received.
 */
export type DepositAddressCache = Pick<Session, "storageKey" | "encryptionKey">;
export interface ShownDepositAddress {
  index: number;
  address: string;
  /** The last receipt the viewer cleared on this reusable address. */
  acknowledgedSweep?: number;
}

const shownKey = (account: DepositAddressCache) =>
  `seal:deposit-addresses:v1:${account.storageKey}`;
const SHOWN_DATA = new TextEncoder().encode("seal-deposit-addresses:1");

/** One position's addresses under one fee schedule, on one factory. */
export const depositAddressSlot = (
  factory: string,
  position: { id: string },
  fees: DepositAddressFees,
) =>
  `${factory.toLowerCase()}:${position.id.toLowerCase()}:${fees.maxFee}:${fees.maxFeeBps}`;

async function readShown(
  account: DepositAddressCache,
): Promise<Record<string, ShownDepositAddress>> {
  try {
    const { iv, data } = JSON.parse(localStorage.getItem(shownKey(account))!);
    const saved: unknown = JSON.parse(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: new Uint8Array(getBytes(iv)),
            additionalData: SHOWN_DATA,
          },
          account.encryptionKey,
          new Uint8Array(getBytes(data)),
        ),
      ),
    );
    return Object.fromEntries(
      Object.entries(saved as Record<string, ShownDepositAddress>).filter(
        ([, shown]) =>
          Number.isSafeInteger(shown?.index) &&
          shown.index >= 0 &&
          shown.index <= MAX_INDEX &&
          typeof shown.address === "string" &&
          isAddress(shown.address) &&
          (shown.acknowledgedSweep === undefined ||
            (Number.isSafeInteger(shown.acknowledgedSweep) &&
              shown.acknowledgedSweep >= 0)),
      ),
    );
  } catch {
    return {}; // None saved yet, or saved with another key.
  }
}

/** The address this browser last showed for `slot`, or undefined. */
export async function shownDepositAddress(
  account: DepositAddressCache,
  slot: string,
): Promise<ShownDepositAddress | undefined> {
  return (await readShown(account))[slot];
}

/** Remembers the address shown for `slot`. The index never goes back: another tab may have moved
 * on to its next ETH address meanwhile. */
export async function saveShownDepositAddress(
  account: DepositAddressCache,
  slot: string,
  shown: ShownDepositAddress,
) {
  const all = await readShown(account);
  const saved = all[slot];
  const address = getAddress(shown.address);
  const sameAddress = saved?.index === shown.index && saved.address === address;
  if (
    saved &&
    (saved.index > shown.index ||
      (sameAddress &&
        (shown.acknowledgedSweep === undefined ||
          shown.acknowledgedSweep === saved.acknowledgedSweep)))
  )
    return;
  all[slot] = { ...shown, address };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: SHOWN_DATA },
    account.encryptionKey,
    new TextEncoder().encode(JSON.stringify(all)),
  );
  try {
    localStorage.setItem(
      shownKey(account),
      JSON.stringify({ iv: hexlify(iv), data: hexlify(new Uint8Array(data)) }),
    );
  } catch {
    /* Optional: without it the address is derived and read again. */
  }
}

/**
 * The configured relayer's sweeping of deposit addresses (`/relay/deposit-addresses`,
 * docs/operations/SIMPLE_RELAYER.md). The app tells it of the address it shows, by the address's
 * terms only; the relayer computes the address itself, watches it, and sweeps it for the fee each
 * time funds arrive. It watches for `expireDays` after it was last told, so the app tells it
 * again whenever it shows the address. What the relayer learns is what the sweep publishes anyway
 * (the terms are its calldata), sooner, and the connection the request came from. Only the
 * configured relayer is told, never the others the app knows.
 */
export interface DepositSweeper {
  /** The factory whose addresses it sweeps: this deployment's. */
  factory: string;
  /** Days it watches an address after it was last told of it. */
  expireDays: number;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const relayerBase = (config: Pick<Config, "relayerUrl">) =>
  config.relayerUrl?.replace(/\/+$/, "");

/** The relayer sweeps this deployment's addresses when `/relay/info` says so for its factory. */
export function depositSweeperFromInfo(
  config: Pick<Config, "relayerUrl" | "chainId" | "pool"> & {
    walletDeployment?: { depositAddresses?: string };
  },
  info: unknown,
): DepositSweeper | undefined {
  const factory = config.walletDeployment?.depositAddresses;
  const value = info as Record<string, unknown> | null;
  const offer = value?.depositAddresses as Record<string, unknown> | null;
  if (
    !config.relayerUrl ||
    !factory ||
    !value ||
    typeof value !== "object" ||
    String(value.chainId) !== String(config.chainId) ||
    typeof value.pool !== "string" ||
    !same(value.pool, config.pool) ||
    !offer ||
    typeof offer !== "object" ||
    typeof offer.factory !== "string" ||
    !isAddress(offer.factory) ||
    !same(offer.factory, factory)
  )
    return undefined;
  const days = Number(offer.expireDays);
  return {
    factory: getAddress(factory),
    expireDays: Number.isSafeInteger(days) && days > 0 ? days : 30,
  };
}

/** Asks the configured relayer whether it sweeps this deployment's deposit addresses. */
export async function depositSweeper(
  config: Config,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DepositSweeper | undefined> {
  const base = relayerBase(config);
  if (!base || !config.walletDeployment?.depositAddresses) return undefined;
  try {
    const response = await request(`${base}/relay/info`, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(8_000),
        ...(signal ? [signal] : []),
      ]),
    });
    if (!response.ok) return undefined;
    const info = await response.json();
    const advertised = depositSweeperFromInfo(config, info);
    if (
      advertised ||
      // After a replacement, the old endpoint may still answer for the same pool.
      // A watch list alone no longer identifies which factory the relayer uses.
      config.sealPool?.previousDepositAddressFactory ||
      info?.depositAddresses !== undefined ||
      !config.sealPool?.depositAddressFactory ||
      info.stack !== "hash-based" ||
      info.mode === "simulate" ||
      String(info.chainId) !== String(config.chainId) ||
      typeof info.pool !== "string" ||
      !same(info.pool, config.sealPool.pool)
    )
      return advertised;
    // Some hash-based relayers serve the endpoint before advertising it in /relay/info.
    // A reserved probe address can distinguish an available watch list from a disabled one.
    const probe = await request(
      `${base}/relay/deposit-addresses/0x0000000000000000000000000000000000000001`,
      {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([
          AbortSignal.timeout(8_000),
          ...(signal ? [signal] : []),
        ]),
      },
    );
    if (
      probe.ok ||
      (probe.status === 404 &&
        (await sweepAnswer(probe))?.error === "not_registered")
    )
      return { factory: config.sealPool.depositAddressFactory, expireDays: 30 };
    return undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined; // Offline: the address still takes deposits, swept from a wallet.
  }
}

export type DepositSweepState =
  | "watching"
  | "received"
  | "sweeping"
  | "swept"
  | "failed"
  | "expired";
const SWEEP_STATES: readonly DepositSweepState[] = [
  "watching",
  "received",
  "sweeping",
  "swept",
  "failed",
  "expired",
];

/** What the relayer reports of one deposit address. */
export interface DepositSweepStatus {
  address: string;
  state: DepositSweepState;
  /** What waits (received, sweeping, failed), or what the relayer swept. */
  amount?: bigint;
  /** The fee a sweep of `amount` pays the relayer: the address's cap. */
  fee?: bigint;
  /** The relayer's sweep transaction. */
  transactionHash?: string;
  /** Who swept a swept address. */
  sweptBy?: "relayer" | "other";
  /** Why funds wait, such as `fee_below_cost`. */
  reason?: string;
  /** Unix seconds: the relayer watches it until then. */
  expiresAt: number;
  /** How many times it was swept, by anyone, since the relayer began this watch. */
  sweeps: number;
}

/** A status for exactly `address`, checked field by field. */
export function parseDepositSweepStatus(
  value: unknown,
  address: string,
): DepositSweepStatus {
  const v = value as Record<string, unknown> | null;
  const integer = (field: unknown) =>
    typeof field === "string" && /^(0|[1-9]\d{0,77})$/.test(field);
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.address !== "string" ||
    !isAddress(v.address) ||
    !same(v.address, address) ||
    !SWEEP_STATES.includes(v.state as DepositSweepState) ||
    !Number.isSafeInteger(v.expiresAt) ||
    !Number.isSafeInteger(v.sweeps) ||
    (v.sweeps as number) < 0 ||
    (v.amount !== undefined && !integer(v.amount)) ||
    (v.fee !== undefined && !integer(v.fee)) ||
    (v.transactionHash !== undefined &&
      !/^0x[\da-f]{64}$/i.test(String(v.transactionHash))) ||
    (v.sweptBy !== undefined &&
      !["relayer", "other"].includes(String(v.sweptBy))) ||
    (v.reason !== undefined && !/^[A-Za-z_]{1,64}$/.test(String(v.reason)))
  )
    throw new Error(
      "The relayer returned an unreadable deposit-address status.",
    );
  return {
    address: getAddress(v.address),
    state: v.state as DepositSweepState,
    expiresAt: Number(v.expiresAt),
    sweeps: Number(v.sweeps),
    ...(v.amount !== undefined ? { amount: BigInt(v.amount as string) } : {}),
    ...(v.fee !== undefined ? { fee: BigInt(v.fee as string) } : {}),
    ...(v.transactionHash !== undefined
      ? { transactionHash: String(v.transactionHash) }
      : {}),
    ...(v.sweptBy !== undefined
      ? { sweptBy: v.sweptBy as "relayer" | "other" }
      : {}),
    ...(v.reason !== undefined ? { reason: String(v.reason) } : {}),
  };
}

/** The relayer would not watch the address. The message is the app's own, never the relayer's. */
export class DepositSweepRefused extends Error {
  constructor(readonly reason: string) {
    super(
      reason === "deposit_address_listed"
        ? en("This address is on the relayer’s deposit screening list.")
        : reason === "client_limit"
          ? en(
              "The relayer won’t watch more deposit addresses from this connection today.",
            )
          : reason === "watch_list_full"
            ? en(
                "The relayer is watching as many deposit addresses as it can right now.",
              )
            : reason === "deposit_sweeps_off"
              ? en("This relayer doesn’t sweep deposit addresses.")
              : [
                    "invalid_terms",
                    "unsupported_position",
                    "no_fee",
                    "address_mismatch",
                  ].includes(reason)
                ? en("The relayer can’t sweep this deposit address.")
                : en("The relayer couldn’t be asked to watch this address."),
    );
    this.name = "DepositSweepRefused";
  }
}

/** The registration the relayer gets: the address's terms and nothing else, not even the address
 * (the relayer computes it), the index, the nonce or anything about the account. */
export function depositSweepRegistration(
  address: Pick<DepositAddress, "terms">,
) {
  const terms = address.terms;
  if (positionOf(terms.position).mode !== "idle")
    throw new DepositSweepRefused("unsupported_position");
  return {
    terms: {
      position: terms.position,
      precommitment: terms.precommitment,
      hint: terms.hint,
      maxFee: terms.maxFee.toString(),
      maxFeeBps: terms.maxFeeBps,
      rescuer: getAddress(terms.rescuer),
    },
  };
}

async function sweepAnswer(response: Response) {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const sweepRefusal = (answer?: Record<string, unknown>) =>
  typeof answer?.reason === "string"
    ? answer.reason
    : typeof answer?.error === "string"
      ? answer.error
      : "unavailable";

/** Registers the address with the configured relayer, which then sweeps it once funds arrive. A
 * relayer cooldown is waited out once. The relayer must agree on the address. */
export async function registerDepositAddress(
  config: Config,
  address: Pick<DepositAddress, "address" | "terms">,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DepositSweepStatus> {
  const base = relayerBase(config);
  if (!base) throw new DepositSweepRefused("deposit_sweeps_off");
  const send = () =>
    admittedFetch(request, `${base}/relay/deposit-addresses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(depositSweepRegistration(address)),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(signal ? [signal] : []),
      ]),
    });
  let response: Response;
  try {
    response = await send();
    const cooldown = relayRetryAfter(response);
    const answer =
      cooldown === undefined ? undefined : await sweepAnswer(response.clone());
    // One write per client every few seconds: wait it out once. A day's limit is not waited for.
    if (cooldown !== undefined && sweepRefusal(answer) !== "client_limit") {
      await relayRetryDelay(
        cooldown * 1000,
        signal ?? AbortSignal.timeout(65_000),
      );
      response = await send();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DepositSweepRefused) throw error;
    throw new DepositSweepRefused("unavailable");
  }
  const answer = await sweepAnswer(response);
  if (!response.ok) throw new DepositSweepRefused(sweepRefusal(answer));
  return parseDepositSweepStatus(answer, address.address);
}

/** The relayer's status of the address, or `undefined` when it doesn't watch it. */
export async function depositSweepStatus(
  config: Config,
  address: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DepositSweepStatus | undefined> {
  const base = relayerBase(config);
  if (!base) return undefined;
  const response = await request(
    `${base}/relay/deposit-addresses/${getAddress(address)}`,
    {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(10_000),
        ...(signal ? [signal] : []),
      ]),
    },
  );
  const answer = await sweepAnswer(response);
  if (response.status === 404 && sweepRefusal(answer) === "not_registered")
    return undefined;
  if (!response.ok) throw new DepositSweepRefused(sweepRefusal(answer));
  return parseDepositSweepStatus(answer, address);
}

/**
 * The relayer's status of the address, after telling the relayer of it where that is due: when it
 * doesn't know the address, when its watch ran out, and when the watch is more than a day old. An
 * address is sent to more than once, so each showing renews the watch for `expireDays`, at most
 * once a day, and the relayer reads an address it was told of in the last day ten times as often.
 */
export async function watchDepositAddress(
  config: Config,
  address: Pick<DepositAddress, "address" | "terms">,
  expireDays: number,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DepositSweepStatus> {
  const known = await depositSweepStatus(
    config,
    address.address,
    request,
    signal,
  ).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (error instanceof DepositSweepRefused) throw error;
    throw new DepositSweepRefused("unavailable");
  });
  const now = Math.floor(Date.now() / 1000);
  // A swept address past its watch still reads "swept": the time says whether it is watched.
  const watched = known && known.state !== "expired" && known.expiresAt > now;
  if (watched && known.expiresAt > now + (expireDays - 1) * 86_400)
    return known;
  try {
    return await registerDepositAddress(config, address, request, signal);
  } catch (error) {
    signal?.throwIfAborted();
    // The renewal can wait for the next showing: the address is still watched.
    if (watched) return known;
    throw error;
  }
}

/** What the screen says of the relayer's sweep of one address. */
export function depositSweepText(
  status: DepositSweepStatus,
  position: Pick<PoolPosition, "symbol" | "decimals">,
) {
  const token = tokenName(position);
  const amount = (
    value: bigint | undefined,
    rounding: AmountRounding = "nearest",
  ) =>
    value === undefined
      ? ""
      : `${tokenAmount(value, position, rounding)} ${token}`;
  const received = status.amount
    ? t("Received {amount}.", { amount: amount(status.amount) }) + " "
    : "";
  if (status.reason === "deposit_address_listed")
    return received + say(new DepositSweepRefused(status.reason).message);
  if (status.reason === "funder_listed")
    return received + t("The relayer blocked this deposit during screening.");
  switch (status.state) {
    case "watching":
      return t(
        "The relayer is watching this address. If you’ve already sent funds, check the network in your sending wallet.",
      );
    case "received":
      return status.reason === "fee_below_cost"
        ? received +
            t(
              "Its fee doesn’t cover the gas to sweep it right now. Sweep it from your wallet, or the relayer sweeps it once gas is cheaper.",
            )
        : received +
            (status.reason
              ? t("The relayer is waiting to retry the sweep.")
              : t("The relayer is preparing the sweep."));
    case "sweeping":
      return (
        received +
        t("The relayer is sweeping it into your private balance now.")
      );
    case "swept":
      return status.sweptBy === "relayer" &&
        status.amount &&
        status.fee !== undefined
        ? t(
            "Swept into your private balance: {amount} after the {fee} fee. It shows once your account syncs.",
            {
              amount: amount(status.amount - status.fee),
              fee: amount(status.fee, "up"),
            },
          )
        : t(
            "Swept into your private balance. It shows once your account syncs.",
          );
    case "failed":
      return (
        received +
        t(
          "The relayer couldn’t sweep it. Sweep it from your wallet for gas only.",
        )
      );
    case "expired":
      return t(
        "The relayer stopped watching this address. Sweep it from a wallet, or open this screen again and the relayer watches it again.",
      );
  }
}
