/**
 * The account's `PositionWallet` on the hash-based pool (`@seal-pool/sdk/stark`), built from:
 * - the account's 24 recovery words, and the vault's `sealWallet` slot for what the words can't
 *   rebuild (`sealWalletStorage` in `wallet-storage.ts`);
 * - `prove` from the page's STARK worker (`stark-prover.ts`), and the prover's synchronous
 *   `helpers` from `loadHelpers()`;
 * - the pool's history in this device's pool-history store (`history-store.ts`), shared by every
 *   wallet of the pool and never kept in the account document;
 * - the relayer's memo store, when the deployment's relayer serves the hash-based pool.
 *
 * Actions are sent by the funding wallet (self-submitted). Relayed submission (`relayClient`)
 * stays off until the relayer serves the hash-based routes.
 */
import {
  PoolHistory,
  PositionWallet,
  RateLimitedError,
  RelayerError,
  batchQuote,
  memoHash,
  relayBatches,
  relayClient,
  staleRoot,
  type MemoStore,
  type PoolPosition,
  type PositionActionRelay,
  type Prove,
  type RelayQuote,
  type BatchTier,
  type BatchWindow,
  type StarkHelpers,
  type TransactionProgress,
} from "@seal-pool/sdk/stark";
import { checkMainnetFee } from "./relay-fee-ceiling";
import { accountRpc, latestBlock } from "./rpc";
import type { Provider } from "ethers";
import { readAccountStorage, writeAccountStorage } from "./account-storage";
import { assertUnlocked } from "./storage";
import { sealWalletStorage, type SealWalletStorage } from "./wallet-storage";
import {
  loadHelpers,
  proveBatch,
  proveConsolidate,
  proveTransact,
  type StarkProgress,
  type StarkProofProgress,
} from "./stark-prover";
import type {
  Config,
  ProofProgress,
  Progress,
  SealPoolDeployment,
  Session,
} from "./types";
import { SealAccountWallet } from "./seal-account";
import { dateLocale, en } from "../../shared/i18n/core";
import { readIntentStatus } from "./intent-status";
import {
  advanceAction,
  failAction,
  relayAccepted,
  relayStatus,
  updateActionProgress,
} from "./action-progress";
import {
  errorText,
  readRelayQuote,
  RelayerDownError,
  RelayerRefusedError,
  relayerUnreachable,
  viaRelayer,
} from "./errors";
import { CREATION_BLOCK_STEP } from "./account-creation-block";
import { browserHistoryStore } from "./seal-history-store";
import { openMemosOffThread } from "./memo-open";
import { batchRouteOffered } from "./batch-settlement";

/** The deployment's hash-based pool, or undefined on a network that has not moved to it. */
export function sealPoolOf(config: Config): SealPoolDeployment | undefined {
  return config.sealPool;
}

export function sealPositions(config: Config): PoolPosition[] {
  return config.sealPool?.positions ?? [];
}

/** One history per pool on this page: every wallet of the pool reads the same logs. */
const histories = new Map<string, PoolHistory>();
export function poolHistoryFor(config: Config) {
  const seal = config.sealPool!;
  const key = `${config.chainId}:${seal.pool.toLowerCase()}:${config.rpcUrl}`;
  let history = histories.get(key);
  if (!history) {
    history = new PoolHistory({
      chainId: config.chainId,
      pool: seal.pool,
      deploymentBlock: seal.deploymentBlock,
      provider: accountRpc(config),
      store: browserHistoryStore(config.chainId, seal.pool),
    });
    histories.set(key, history);
  }
  return history;
}

/**
 * The relayer's memo store, when the deployment's relayer serves this hash-based pool
 * (`/relay/info` says so). Otherwise none: incoming payments then arrive by their payment file
 * or link, and the wallet's own memos stay unpublished.
 */
const relayers = new Map<string, Promise<MemoStore | undefined>>();
export function memoStoreFor(config: Config): Promise<MemoStore | undefined> {
  const seal = config.sealPool;
  if (!seal || !config.relayerUrl) return Promise.resolve(undefined);
  const key = `${config.chainId}:${config.relayerUrl}:${seal.pool.toLowerCase()}`;
  let found = relayers.get(key);
  if (!found) {
    const options = {
      url: config.relayerUrl,
      chainId: BigInt(config.chainId),
      pool: seal.pool,
    };
    // Info and incoming memo reads are on the balance refresh path. Bound
    // every GET separately, including its body. Keep publication unchanged.
    const reader = relayClient({
      ...options,
      retryAfterLimitSeconds: 2,
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(6_000) }),
    });
    // A feed page carries up to 500 memos (about 1 MB).
    const feedReader = relayClient({
      ...options,
      retryAfterLimitSeconds: 2,
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(30_000) }),
    });
    found = reader
      .info()
      .then(
        (): MemoStore => ({
          get: reader.memos.get,
          put: relayClient(options).memos.put,
          feed: feedReader.memos.feed,
        }),
      )
      .catch(() => {
        // One failed read (a phone waking, a dropped connection) is asked again next time.
        relayers.delete(key);
        return undefined;
      });
    relayers.set(key, found);
  }
  return found;
}

/** The memo store of each relayer and pool (`walletMemoStore`). */
const walletStores = new Map<string, MemoStore>();
/** How long a wallet's memo store waits, after the relayer couldn't be reached, to ask again. */
const MEMO_STORE_RETRY_MS = 15_000;

/** The payments a wallet of this tab sent while the memo store couldn't be reached, by memo hash. */
const undeliveredMemos = new Set<string>();

/**
 * Whether the payment carrying `memo` was sent by the funding wallet while the relayer's memo store
 * couldn't be reached: its recipient's account won't find it by itself, so the person is told to
 * send them the payment file (`UNDELIVERED`).
 */
export const memoUndelivered = (memo: string | undefined) =>
  memo !== undefined && undeliveredMemos.has(memoHash(memo).toLowerCase());

/**
 * The memo store a wallet keeps for its lifetime, for its `memos` option. It asks `memoStoreFor`
 * at each read and each payment, again once MEMO_STORE_RETRY_MS has passed since the relayer last
 * couldn't be reached, so one failed relayer info read never leaves the wallet without a store.
 * - A read that can't reach the store fails; the scan reads it again later. To the feed's reader it
 *   is a store that asks for a pause (`RateLimitedError`), so a short outage doesn't send a long
 *   read to one request per memo.
 * One per relayer and pool, so the wallets of a page share what they learn of its feed.
 * - A payment the funding wallet sends still goes out without the team's relayer: when its message
 *   can't be stored (the relayer can't be reached, or doesn't take it), it is sent without it and
 *   marked undelivered (`memoUndelivered`), and its receipt says to send the payment file.
 * None where the deployment names no relayer.
 */
export function walletMemoStore(config: Config): MemoStore | undefined {
  const seal = config.sealPool;
  if (!seal || !config.relayerUrl) return undefined;
  const key = `${config.chainId}:${seal.pool.toLowerCase()}:${config.relayerUrl}`;
  const known = walletStores.get(key);
  if (known) return known;
  let failedAt = Number.NEGATIVE_INFINITY;
  const reach = async () => {
    if (Date.now() - failedAt < MEMO_STORE_RETRY_MS) return undefined;
    const found = await memoStoreFor(config);
    if (!found) failedAt = Date.now();
    return found;
  };
  const wallet: MemoStore = {
    get: async (hash) => {
      const store = await reach();
      if (!store)
        throw new Error(
          en(
            "The relayer’s message store can’t be reached. Try again in a moment.",
          ),
        );
      return store.get(hash);
    },
    put: async (memo) => {
      const key = memoHash(memo).toLowerCase();
      const store = await reach();
      const stored = store
        ? await store.put(memo).then(
            () => true,
            () => false,
          )
        : false;
      if (stored) undeliveredMemos.delete(key);
      else undeliveredMemos.add(key);
    },
    feed: async (after, limit) => {
      const store = await reach();
      if (!store?.feed) throw new RateLimitedError(MEMO_STORE_RETRY_MS / 1_000);
      return store.feed(after, limit);
    },
    feedPoints: feedPoints(`seal-memo-feed:v1:${key}`),
  };
  walletStores.set(key, wallet);
  return wallet;
}

/**
 * Where the relayer's memo feed meets blocks (`MemoStore.feedPoints`), kept on this device so a
 * reload resumes its feed reads without searching for its place. Public: every reader of the
 * relayer sees the same feed. Without storage they are found again on each load.
 */
function feedPoints(key: string): NonNullable<MemoStore["feedPoints"]> {
  return {
    load() {
      try {
        const saved = JSON.parse(localStorage.getItem(key) ?? "null");
        return Array.isArray(saved) ? saved : undefined;
      } catch {
        return undefined;
      }
    },
    save(points) {
      try {
        localStorage.setItem(key, JSON.stringify(points));
      } catch {
        // Only a few requests are lost without it.
      }
    },
  };
}

/**
 * The block the account was made at, from its document, when it is this deployment's: logs before
 * it hold none of its notes or payments (`PositionWalletOptions.startBlock`). None for an account
 * restored from its words alone, which reads from the deployment, nor for a block that is not a
 * multiple of `CREATION_BLOCK_STEP` (a development build's): asking for it would name the account.
 */
export function accountStartBlock(
  config: Config,
  vault: Pick<Session["vault"], "creationBlock">,
): number | undefined {
  const seal = config.sealPool;
  const origin = vault.creationBlock;
  if (
    !seal ||
    !origin ||
    origin.chainId !== config.chainId ||
    origin.deploymentId !== config.deploymentId ||
    !Number.isSafeInteger(origin.number) ||
    origin.number % CREATION_BLOCK_STEP !== 0 ||
    origin.number <= seal.deploymentBlock
  )
    return undefined;
  return origin.number;
}

const checkedStarts = new Map<string, Promise<number | undefined>>();

/**
 * `accountStartBlock`, used only while the chain still holds that block with the hash the account
 * recorded: a chain that was reset, or an RPC that answered wrongly when the account was made,
 * reads from the deployment instead. Checked once per page load; a failed read is tried again on
 * the next wallet and reads from the deployment meanwhile.
 */
export async function verifiedStartBlock(
  config: Config,
  vault: Pick<Session["vault"], "creationBlock">,
  provider: Pick<Provider, "getBlock"> = accountRpc(config),
): Promise<number | undefined> {
  const start = accountStartBlock(config, vault);
  const origin = vault.creationBlock;
  if (start === undefined || !origin) return undefined;
  const hash = origin.hash.toLowerCase();
  const key = `${config.chainId}:${config.deploymentId}:${start}:${hash}`;
  let checked = checkedStarts.get(key);
  if (!checked) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    checked = Promise.race([
      provider.getBlock(start),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out")), 5_000);
      }),
    ])
      .finally(() => clearTimeout(timer))
      .then((block) =>
        block?.hash?.toLowerCase() === hash ? start : undefined,
      );
    checkedStarts.set(key, checked);
    checked.catch(() => checkedStarts.delete(key));
  }
  return checked.catch(() => undefined);
}

/**
 * One reviewed fee quote covers one proof. Extra consolidation fees require their own review.
 * `newRoot`: the notes the action spends are newer than every committed root, so its transaction
 * commits the pool's current root inline and the fee prices that in
 * (`PositionWallet.commitsRoot`).
 */
export async function fundsRelay(
  config: Config,
  operation: "transfer" | "withdraw" | "convert" | "consolidate",
  position: string,
  chainTime: bigint,
  newRoot = false,
) {
  if (!config.sealPool || !config.relayerUrl || !config.relayerSubmissionKey)
    throw new Error("This network has no configured private relayer.");
  const client = feeClient(config);
  const info = await feeInfo(config, client);
  if (
    info.submissionKey !== config.relayerSubmissionKey ||
    !info.operations.includes(operation)
  )
    throw new Error(
      "The relayer configuration changed. Refresh before trying again.",
    );
  const quote = await readRelayQuote(() =>
    client.quote(operation, position, { newRoot }),
  );
  if (
    quote.transport !== "private-queue" ||
    quote.submissionKey !== info.submissionKey ||
    quote.relayer.toLowerCase() !== info.relayer.toLowerCase() ||
    BigInt(quote.fee) < 0n ||
    !validDeadline(BigInt(quote.deadline), chainTime)
  )
    throw new Error("The relayer returned an invalid or expired fee quote.");
  await checkMainnetFee(
    config,
    operation,
    position,
    BigInt(quote.fee),
    newRoot,
    { networkCost: quote.networkCost },
  );
  return reviewedRelay(config, client, quote);
}

/** What the relayer step says when the relayer didn't answer the submission. */
export const RELAYER_UNREACHABLE_STEP = en("The relayer is temporarily down");

/** No answer from the relayer: a network failure, a timeout, or its gateway's 502, 503 or 504. */
export function submissionUnreachable(error: unknown) {
  return (
    relayerUnreachable(error) ||
    (error instanceof Error && /^Relayer: 50[234]$/.test(error.message))
  );
}

/**
 * `relay`, its submission followed on the action's steps (`action-progress.ts`): sending, the
 * relayer accepting it (its status id, its transaction once known, the message it carries), or
 * the relayer not answering or refusing it.
 */
export function followedRelay(
  relay: PositionActionRelay,
  statusId: string,
): PositionActionRelay {
  return {
    ...relay,
    submit: async (operation, proof, memo, paying, conversionPrecommitment) => {
      updateActionProgress((progress) => advanceAction(progress, "sending"));
      try {
        const sent = await relay.submit(
          operation,
          proof,
          memo,
          paying,
          conversionPrecommitment,
        );
        updateActionProgress((progress) => {
          const accepted = relayAccepted(progress, {
            statusId,
            transactionHash: sent?.status ? undefined : sent?.transactionHash,
            memo,
          });
          return sent?.status
            ? relayStatus(accepted, readIntentStatus(sent.status))
            : accepted;
        });
        return sent;
      } catch (error) {
        if (
          error instanceof RelayerError &&
          error.httpStatus === 503 &&
          error.message === "admission_unavailable"
        ) {
          const until = new Date(
            Number(relay.deadline) * 1000,
          ).toLocaleTimeString(dateLocale());
          const message = en`The relayer couldn’t confirm this request. Your funds stay pending until it settles or the proof expires at ${until}. Refresh your balance before trying again.`;
          updateActionProgress((progress) =>
            failAction(progress, message, Date.now(), true),
          );
          throw new Error(message, { cause: error });
        }
        const unreachable = submissionUnreachable(error);
        updateActionProgress((progress) =>
          failAction(
            progress,
            unreachable ? RELAYER_UNREACHABLE_STEP : errorText(error),
          ),
        );
        if (unreachable) throw new RelayerDownError();
        // A stale root goes to the wallet as it is: it proves the action again.
        if (
          error instanceof RelayerError &&
          error.httpStatus === 422 &&
          !staleRoot(error)
        )
          throw new RelayerRefusedError(error);
        throw error;
      }
    },
  };
}

// The direct request asks for ten minutes. Each batch slot sets its own
// wait. In both cases allow the same clock margin on the original and replacement.
function validDeadline(deadline: bigint, now: bigint, wait = 600) {
  return deadline > now && deadline <= now + BigInt(wait) + 360n;
}

/**
 * A reviewed relay, each submission followed on the action's steps (`followedRelay`). Quoted
 * again (`requote`) when the wallet finds its notes need the inline commit priced in: a batch slot
 * stays a batch slot of the same tier, waiting no longer than it may over the current root.
 */
function reviewedRelay(
  config: Config,
  client: ReturnType<typeof relayClient>,
  quote: RelayQuote,
  timeoutSeconds?: BatchWindow,
): PositionActionRelay {
  const reviewed = (relay: PositionActionRelay): PositionActionRelay => ({
    ...followedRelay(relay, relay.quoteId ?? quote.id),
    next: undefined,
    requote: async (newRoot) => {
      // The SDK keeps the operation, position and tier, but the replacement
      // quote has its own fee. Reprice it before returning it to the prover.
      const next = await readRelayQuote(() => relay.requote!(newRoot));
      // The review may have been open for some time. Use the current chain
      // clock, including for free quotes and when a fresh root shortens the wait.
      const block = await latestBlock(accountRpc(config));
      if (
        !validDeadline(
          next.deadline,
          BigInt(block.timestamp),
          next.timeoutSeconds,
        )
      )
        throw new Error(
          "The relayer returned an invalid or expired fee quote.",
        );
      const amount = next.publicFee ?? next.fee?.shares;
      if (amount === undefined || amount < 0n)
        throw new Error(
          "The relayer returned an invalid or expired fee quote.",
        );
      await checkMainnetFee(
        config,
        quote.operation,
        quote.feePosition,
        quote.route === "batch"
          ? [{ tier: quote.tier, fee: String(amount) }]
          : amount,
        newRoot,
        { head: block, networkCost: next.networkCost },
      );
      return reviewed(next);
    },
  });
  return reviewed(client.relay(quote, { timeoutSeconds }));
}

/** The relayer's batch route as `/relay/info` lists it, for an action it batches. */
export interface BatchRoute {
  tiers: BatchTier[];
  defaultTier: BatchTier;
  windows: BatchWindow[];
}

/**
 * Whether the deployment's relayer batches `operation`: only where the deployment names its batch
 * settlement (`batchRouteOffered`) and `/relay/info` lists `operation` under `batch`
 * (`relayBatches`), with the tiers and waits it quotes. Undefined otherwise, so the review shows
 * the direct route alone.
 */
export async function batchRoute(
  config: Config,
  operation: "transfer" | "withdraw",
): Promise<BatchRoute | undefined> {
  if (
    !batchRouteOffered(config) ||
    !config.sealPool ||
    !config.relayerUrl ||
    !config.relayerSubmissionKey
  )
    return undefined;
  const info = await feeInfo(config, feeClient(config));
  if (
    info.submissionKey !== config.relayerSubmissionKey ||
    !info.batch ||
    !relayBatches(info, operation)
  )
    return undefined;
  return {
    tiers: info.batch.tiers,
    defaultTier: info.batch.defaultTier,
    windows: info.batch.windows,
  };
}

const feeClient = (config: Config) =>
  relayClient({
    url: config.relayerUrl!,
    chainId: BigInt(config.chainId),
    pool: config.sealPool!.pool,
    // Both mainnets need time for the admission challenge and fee oracle reads.
    quoteTimeoutMs: [1, 8453].includes(config.fork?.chainId ?? config.chainId)
      ? 12_000
      : 6_000,
  });

// The direct and batch routes ask for the same configuration concurrently.
// Share only an outstanding read. A new review must check the relayer again.
type FeeClient = ReturnType<typeof feeClient>;
const feeInfoReads = new Map<string, ReturnType<FeeClient["info"]>>();
function feeInfo(config: Config, client: FeeClient) {
  const key = `${config.chainId}:${config.relayerUrl}:${config.sealPool!.pool.toLowerCase()}`;
  const pending = feeInfoReads.get(key);
  if (pending) return pending;
  const read = viaRelayer(() => client.info()).finally(() =>
    feeInfoReads.delete(key),
  );
  feeInfoReads.set(key, read);
  return read;
}

/** A batch slot quoted for an action: its relay, fee tier and wait. */
export interface BatchSlotRelay {
  relay: PositionActionRelay;
  tier: BatchTier;
  window: BatchWindow;
}

/**
 * The relayer's batch slots for an action, beside its direct quote (`fundsRelay`), from one
 * request: a quote for every fee tier at every wait the relayer offers (`batchQuotes`), each
 * checked to be the relayer's, for its tier, ending within its wait. `slot` is the one of a tier
 * and wait, or undefined where the relayer (or `batchRoute`) offers none. Only where the relayer
 * batches the action (`batchRoute`), else undefined.
 */
export async function batchRelays(
  config: Config,
  operation: "transfer" | "withdraw",
  position: string,
  chainTime: bigint,
  {
    newRoot = false,
    route: known,
  }: {
    newRoot?: boolean;
    /** The route as `batchRoute` read it just now, so it isn't read again. */
    route?: BatchRoute;
  } = {},
): Promise<
  | {
      route: BatchRoute;
      slot(tier: BatchTier, window: BatchWindow): BatchSlotRelay | undefined;
    }
  | undefined
> {
  const route = known ?? (await batchRoute(config, operation));
  if (!route) return undefined;
  const client = feeClient(config);
  const [info, quotes] = await Promise.all([
    feeInfo(config, client),
    readRelayQuote(() => client.batchQuotes(operation, position, { newRoot })),
  ]);
  // A cached route may predate a change of submission key.
  if (
    !config.relayerSubmissionKey ||
    info.submissionKey !== config.relayerSubmissionKey
  )
    throw new Error(
      "The relayer configuration changed. Refresh before trying again.",
    );
  for (const { window, quote } of quotes)
    if (
      quote.route !== "batch" ||
      quote.transport !== "private-queue" ||
      quote.submissionKey !== info.submissionKey ||
      quote.relayer.toLowerCase() !== info.relayer.toLowerCase() ||
      BigInt(quote.fee) < 0n ||
      !validDeadline(BigInt(quote.deadline), chainTime, window)
    )
      throw new Error("The relayer returned an invalid or expired fee quote.");
  await checkMainnetFee(
    config,
    operation,
    position,
    quotes.map(({ quote }) => quote),
    newRoot,
  );
  const made = new Map<string, BatchSlotRelay>();
  return {
    route,
    slot(tier, window) {
      if (!route.tiers.includes(tier) || !route.windows.includes(window))
        return undefined;
      const key = `${tier}:${window}`;
      let slot = made.get(key);
      const quote = slot ? undefined : batchQuote(quotes, tier, window);
      if (quote) {
        slot = {
          relay: reviewedRelay(config, client, quote, window),
          tier,
          window,
        };
        made.set(key, slot);
      }
      return slot;
    },
  };
}

/**
 * The relayer's batch slot for an action at fee `tier`, waiting at most `window` seconds
 * (`batchRelays`): only where the relayer batches it, else undefined. Throws where the relayer
 * doesn't offer that tier or wait.
 */
export async function batchRelay(
  config: Config,
  operation: "transfer" | "withdraw",
  position: string,
  chainTime: bigint,
  {
    newRoot = false,
    tier,
    window,
    route,
  }: {
    newRoot?: boolean;
    tier?: BatchTier;
    window?: BatchWindow;
    /** The route as `batchRoute` read it just now, so it isn't read again. */
    route?: BatchRoute;
  } = {},
): Promise<BatchSlotRelay | undefined> {
  const slots = await batchRelays(config, operation, position, chainTime, {
    newRoot,
    route,
  });
  if (!slots) return undefined;
  const slot = slots.slot(
    tier ?? slots.route.defaultTier,
    window ?? slots.route.windows[0],
  );
  if (!slot)
    throw new Error("The relayer doesn’t offer this batch tier or wait.");
  return slot;
}

/** The deployment's relayer, for following its batch slots (`SealAccountWallet.followBatch`). */
export function batchFollower(config: Config) {
  if (!config.sealPool || !config.relayerUrl)
    throw new Error("This network has no configured private relayer.");
  return relayClient({
    url: config.relayerUrl,
    chainId: BigInt(config.chainId),
    pool: config.sealPool.pool,
  });
}

export interface SealWalletHooks {
  /** Each stage of an action, for its progress line. */
  onStage?: TransactionProgress;
  /** Each proof's progress in the worker: loading the runtime, then proving. */
  onProof?: StarkProgress;
  /** Stops a proof that is running (the worker is terminated). */
  signal?: () => AbortSignal | undefined;
}

/** The STARK worker as the SDK's `Prove`, reporting to `hooks`. */
export function browserProve(session: Session, hooks: SealWalletHooks): Prove {
  return (async (
    kind: "transact" | "batch" | "consolidate",
    witness: unknown,
  ) => {
    assertUnlocked(session);
    const proof =
      kind === "consolidate"
        ? await proveConsolidate(
            witness as Parameters<typeof proveConsolidate>[0],
            hooks.onProof,
            hooks.signal?.(),
          )
        : kind === "batch"
          ? await proveBatch(
              witness as Parameters<typeof proveBatch>[0],
              hooks.onProof,
              hooks.signal?.(),
            )
          : await proveTransact(
              witness as Parameters<typeof proveTransact>[0],
              hooks.onProof,
              hooks.signal?.(),
            );
    assertUnlocked(session);
    return {
      result: proof.result,
      ms: proof.ms,
      memoryBytes: proof.memoryBytes,
      threads: proof.threads,
    };
  }) as Prove;
}

/**
 * A memo position counts the memos one relayer gave. Another relayer (chosen in Settings, or the
 * deployment's new one) may hold memos the last one never had, so the account reads every memo
 * again from it. This device keeps, per account and deployment, the relayer it last read.
 */
export async function readMemosAgainOnNewRelayer(
  config: Config,
  session: Pick<Session, "storageKey">,
  storage: Pick<SealWalletStorage, "state" | "save">,
) {
  const key = `seal:memo-relayer:v1:${session.storageKey}`;
  const relayer = config.relayerUrl ?? "";
  try {
    const last = await readAccountStorage(key);
    if (last === relayer) return;
    if (last !== null && storage.state.memosScanned) {
      storage.state.memosScanned = 0;
      await storage.save(structuredClone(storage.state));
    }
    await writeAccountStorage(key, relayer);
  } catch {
    // Compared again when the wallet is next built.
  }
}

/**
 * The catalog's other deployments with a deposit-address factory, by the domain their addresses'
 * hints and notes are derived with: one of their addresses can receive its asset on this network.
 */
export const depositDomainsOf = (
  config: Config,
  deployments: readonly Config[],
) =>
  deployments.flatMap((other) => {
    const seal = other.sealPool;
    return seal?.depositAddressFactory &&
      (other.chainId !== config.chainId ||
        seal.pool.toLowerCase() !== config.sealPool?.pool.toLowerCase())
      ? [{ chainId: BigInt(other.chainId), pool: seal.pool }]
      : [];
  });

/** The open account's wallet on the deployment's hash-based pool. */
export async function createSealWallet(
  config: Config,
  session: Session,
  hooks: SealWalletHooks = {},
  /** The catalog's deployments: deposits swept here for their addresses are the account's too. */
  deployments: readonly Config[] = [],
) {
  const seal = sealPoolOf(config);
  if (!seal) throw new Error("This network has no hash-based pool yet.");
  // Asked at each memo read and write: a relayer down while the wallet is built is asked again.
  const memos = walletMemoStore(config);
  void memoStoreFor(config);
  const [helpers, startBlock] = await Promise.all([
    loadHelpers(),
    verifiedStartBlock(config, session.vault),
  ]);
  const storage = await sealWalletStorage(session, {
    chainId: config.chainId,
    pool: seal.pool,
  });
  await readMemosAgainOnNewRelayer(config, session, storage);
  return new PositionWallet({
    chainId: BigInt(config.chainId),
    pool: seal.pool,
    deploymentBlock: seal.deploymentBlock,
    positions: seal.positions,
    adapters: {
      margin: seal.marginAdapters?.find((adapter) => adapter.open)?.poolAdapter,
      marginSponsor: seal.marginAdapters?.find((adapter) => adapter.open)
        ?.sponsor,
      previousMargins: seal.marginAdapters
        ?.filter((adapter) => !adapter.open)
        .map((adapter) => adapter.poolAdapter),
      intent: seal.intentAdapter,
      rfq: seal.rfqAdapter,
      convert: seal.convertAdapter,
      deposit: seal.depositAdapter,
      depositAddressFactory: seal.depositAddressFactory,
    },
    rpc: accountRpc(config),
    words: storage.words,
    helpers: helpers as unknown as StarkHelpers,
    prove: browserProve(session, hooks),
    proofsVerifiedByProver: true,
    memos,
    startBlock,
    depositDomains: depositDomainsOf(config, deployments),
    openMemos: openMemosOffThread,
    // Cancel stops an order waiting for the root it asked for, before it sends anything more.
    signal: hooks.signal,
    history: poolHistoryFor(config),
    state: storage.state,
    save: storage.save,
    onTransactionProgress: (stage) => hooks.onStage?.(stage),
  });
}

const STAGES: Record<Parameters<TransactionProgress>[0], string> = {
  approve: en("Approve the token in your wallet."),
  proving: en("Generating your private proof…"),
  wallet: en("Confirm the transaction in your wallet."),
  relay: en("Sending it through the relayer…"),
  confirming: en("Waiting for network confirmation…"),
  syncing: en("Updating your private balance…"),
};
/**
 * A STARK worker report as the proof status reads it: loading the runtime, then proving, with the
 * threads it proves on, why it is one thread when it is, and how long proving should take.
 */
export function proofProgress(progress: StarkProofProgress): ProofProgress {
  return {
    id: progress.id,
    status: progress.status,
    elapsedMs: progress.elapsedMs,
    provingElapsedMs: progress.provingElapsedMs,
    estimatedComputeMs: progress.estimatedComputeMs,
    threads: progress.threads,
    singleThreadReason: progress.singleThreadReason,
    phase: progress.phase,
  };
}

/**
 * The open account on the deployment's hash-based pool, reporting each stage and proof to
 * `progress`. `signal` stops a proof that is running.
 */
export async function createSealAccount(
  config: Config,
  session: Session,
  progress: Progress,
  signal?: () => AbortSignal | undefined,
  deployments: readonly Config[] = [],
) {
  const sdk = await createSealWallet(
    config,
    session,
    {
      onStage: (stage) => progress(STAGES[stage], undefined, undefined, stage),
      onProof: (message, proof) => progress(message, proofProgress(proof)),
      signal,
    },
    deployments,
  );
  return new SealAccountWallet(sdk, accountRpc(config));
}
