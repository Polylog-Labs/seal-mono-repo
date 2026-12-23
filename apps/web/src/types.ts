import type { Signer } from "ethers";
import type { AssetMode, TokenSymbol } from "./assets";
export type { TokenSymbol } from "./assets";
export interface TokenConfig {
  symbol: TokenSymbol;
  mode?: AssetMode;
  stablecoin?: boolean;
  address: string;
  pool: string;
  vault: string;
  decimals: number;
  scope: string;
  deploymentBlock: number;
  permit?: import("@seal-pool/sdk").PermitMetadata;
}
/**
 * The hash-based pool (`SealPool`, docs/hash-based/SPEC.md) as a deployment names it: the fork
 * configuration's `sealPool` section (scripts/lib/seal-deployment.ts), which seal-cli reads too.
 * The pool's adapters come from here, never from a relayer.
 */
export interface SealPoolDeployment {
  chainId: number;
  pool: string;
  /** The block of the pool's deployment: its history starts here. */
  deploymentBlock: number;
  /** seal-cli's name for `deploymentBlock`. */
  fromBlock?: number;
  aavePool?: string;
  weth?: string;
  /** Optional generations of the margin extension. Earlier ones remain available for closing. */
  marginAdapters?: import("../../shared/margin-markets").MarginDeployment[];
  intentAdapter?: string;
  rfqAdapter?: string;
  depositAdapter?: string;
  convertAdapter?: string;
  routeSolver?: string;
  depositAddressFactory?: string;
  /** Only for deposits and recovery at addresses issued before a factory replacement. */
  previousDepositAddressFactory?: string;
  /**
   * `BatchSettlement`, the pool's batch verifier (its `rootVerifier`): where a deployment names
   * it, its relayer's batch route settles through it, and reviews offer that route
   * (`batchRouteOffered`) wherever `/relay/info` lists the action under `batch`.
   */
  batchSettlement?: string;
  /** Registered positions: `token | mode << 160`, ETH as the zero address. */
  positions: import("@seal-pool/sdk/stark").PoolPosition[];
}
/** A listed position as displayed in the wallet. */
export type PoolPosition = Omit<import("@seal-pool/sdk/stark").PoolPosition, "token"> & { underlying: string };

export interface Config {
  /** The SealPool deployment. Previews can omit on-chain configuration. */
  sealPool?: SealPoolDeployment;
  /** Wallet view of the positions and adapters derived from the SealPool deployment. */
  walletDeployment?: {
    fromBlock: number;
    positions: PoolPosition[];
    /** `SealIntentAdapter`: Dutch-auction intents filled by any solver. */
    intents?: string;
    /** `SealDepositAdapter`: deposits signed by the owner and submitted by the intent service. */
    depositAdapter?: string;
    /** `SealRfqAdapter`: private RFQ trades with makers. RFQ legs name this adapter only; a
     * relayer's advertised adapter is never used. */
    rfq?: string;
    /** `SealEth`: ETH deposits into WETH positions in one transaction, and WETH withdrawals that
     * arrive as ETH. Anyone may submit a withdrawal for its fee. */
    eth?: string;
    /** `SealDepositAddressFactory`: the account's deposit addresses, which an exchange withdraws
     * to, swept into a private note by a relayer or anyone for a capped fee. */
    depositAddresses?: string;
    /** This release supports commercial exchange withdrawals on Ethereum mainnet. */
    mainnetExchangeDeposits?: true;
    /** Disposable Sepolia markets: the test router and the Uniswap-style exchange the swap
     * quoter prices through. */
    mockMarkets?: {
      router: string;
      exchange: { factory: string; quoter: string; poolFee: number };
    };
  };
  /** Contract/circuit generation, separate from the configuration schema version. */
  preview?: boolean;
  /** Disposable mintable tokens and simulated Aave reserves on Sepolia only. */
  testAssets?: "sepolia-mock-aave-uniswap-v1";
  mockDex?: "constant-product-v1";
  governance?: "additive-testnet-v1" | "sepolia-eoa";
  authority?: string;
  feePolicy?: "timelocked-v1";
  verifierPolicy?: "fixed-v1";
  /** Example swap rates for the sandbox only. Live deployments read every fee from the chain. */
  protocolFees?: {
    stableSwapBps: number;
    otherSwapBps: number;
  };
  version: number;
  local: boolean;
  deploymentId: string;
  chainId: number;
  chainName: string;
  rpcUrl: string;
  /** Wallet transport may broadcast; a hosted account-read proxy may not. */
  walletRpcUrl?: string;
  /** With `rpcPolicy`, endpoints to fail over to; without it, full-history nodes for reads the RPC
   * refuses as pruned history. */
  rpcFallbacks?: string[];
  rpcPolicy?: import("@seal-pool/sdk").RpcSafetyPolicy;
  pool: string;
  aavePool: string;
  recoveryMode?: "archive" | "local";
  /** Best-effort encrypted transfer delivery; local backups remain authoritative. */
  transferDelivery?: "relayer";
  /** Recovery scans public chain data. */
  recoveryIndex?: "public";
  archiveUrl?: string;
  archiveReplicas?: string[];
  archiveWriteQuorum?: number;
  relayerUrl?: string;
  /** Every relayer the deployment names, `relayerUrl` first. The app spreads quotes and writes
   * across them (and the relayers the user adds); each is checked against this deployment at
   * `/relay/info`. Only `relayerUrl` may have a pinned key. */
  relayers?: string[];
  relayerTransport?: "private-queue";
  relayerDiscoverKey?: boolean;
  /** Pin the worker's encryption key independently of the API's quote response. */
  relayerSubmissionKey?: string;
  depositAdapter?: string;
  tokens: TokenConfig[];
  accounts?: string[];
  fork?: {
    chainId?: number;
    blockNumber: number;
    blockHash: string;
    /** Archive endpoint for public quotes at the fork's reference block. */
    marketRpcUrl?: string;
  };
  networkFees?: Omit<import("@seal-pool/sdk").NetworkFeeProfile, "chainId">;
  /** Read-only V3 markets for sandbox quotes; never an execution adapter. */
  marketSwap?: Pick<
    import("./quote").V3QuoteDeployment,
    "factory" | "quoter" | "pools"
  >;
  swap?: Pick<
    import("./quote").V3QuoteDeployment,
    "factory" | "quoter" | "pools"
  > & { adapter: string };
}
export interface DeploymentCatalog {
  kind: "seal-deployments";
  version: 1;
  defaultDeploymentId: string;
  deployments: Config[];
}
export interface OrdinaryNote {
  token: TokenSymbol;
  value: bigint;
  nullifier: bigint;
  commitment: bigint;
  precommitment?: bigint;
}
export interface Activity {
  id: string;
  kind:
    | "deposit"
    | "send"
    | "receive"
    | "reclaim"
    | "withdraw"
    | "combine"
    | "swap"
    /** Written by releases that offered margin; still in saved accounts. */
    | "margin";
  token: TokenSymbol;
  amount: string;
  timestamp: number;
  txHash: string;
  detail?: string;
  recoveryHash?: string;
  recipient?: string;
  /** The receive address a payment arrived at: 0 is the main address. */
  address?: number;
  /** The token a swap bought. */
  swapTo?: TokenSymbol;
  swapRoute?: "rfq";
  received?: string;
  /** The order (intent id) a market swap placed: its status and fill are that order's. Absent from
   * records saved before swaps named it. */
  intent?: string;
  /** A private-quote trade's hash, which its RFQ leg (`rfqLegs`) names: what the leg sold and
   * bought, from the account file. Absent from records saved before trades named it. */
  trade?: string;
}
export interface AccountVault {
  /** The account's state on the hash-based pool: what its recovery words can't rebuild. */
  sealWallet?: import("@seal-pool/sdk/stark").PositionWalletState;
  /** Encrypted openings, ephemeral order keys and resumable public collection proofs. */
  positionWallet?: import("@seal-pool/sdk").PositionWalletState;
  positionRecovery?: Record<string, string>;
  /** A private account opened by its device password; absent for local test personas. */
  access?: { kind: "private"; id: string; name: string };
  /** Device enrollment time; recovery must not replace an older account's origin. */
  createdAt?: number;
  creationBlock?: {
    chainId: number;
    deploymentId: string;
    number: number;
    hash: string;
  };
  transferRecords?: Record<string, import("./transfer-records").TransferRecord>;
  version: 1;
  /** Stable chain observations; polling timestamps and prices stay outside history. */
  accountState?: {
    block: number;
    blockHash: string;
    shares: { token: TokenSymbol; shares: bigint }[];
    transfers: Pick<
      TransferSummary,
      "token" | "commitment" | "role" | "spent" | "settledAs"
    >[];
  };
  contacts?: import("./contacts").Contact[];
  /** Secret behind every receive address; see receive-addresses.ts. */
  addressSeed?: Uint8Array;
  /** Receive addresses beyond the main one, each its own owner on chain. */
  addresses?: import("./receive-addresses").ReceiveAddressRecord[];
  /** Saved notes and checkpoints of each extra address, keyed by its index. */
  addressWallets?: Record<string, import("@seal-pool/sdk").PositionWalletState>;
  /** Move what arrives at other addresses into the main balance. On unless false. */
  autoMoveToMain?: boolean;
  /** Makers' refusals of this account's RFQ trades, with the evidence; see rfq-route.ts. */
  rfqRefusals?: import("./rfq-route").RfqRefusalRecord[];
  /**
   * Commitments of payments that arrived by themselves and were announced (or counted as seen),
   * so none is announced twice; see payment-arrivals.ts. Absent until the account first keeps it.
   */
  announcedPayments?: string[];
  /**
   * When each received reclaimable payment is collected on its own, by its note's nullifier
   * (auto-collect.ts). This device's own plan: never exported.
   */
  autoCollect?: import("./auto-collect").CollectSchedule;
  /**
   * The actions this device sent on the relayer's batch route, by in-flight record id: what their
   * wait says and the activity entry each records once it settles (batch-settlement.ts). This
   * device's own: never exported. The in-flight record itself is the account's.
   */
  batchSlots?: Record<string, import("./batch-settlement").BatchSlotLabel>;
  keyFormat: 1;
  /** Account keys, with the 32 bytes of entropy behind the 24 recovery words. */
  keys: import("./account-root").VaultKeys;
  /** When the recovery sheet was checked by code, file or words. */
  recoveryVerifiedAt?: number;
  /** Last download attempt. A browser can cancel it without telling the app. */
  recoverySavedAt?: number;
  /** Wallets this account withdrew to lately, newest first; see withdraw-destinations.ts. */
  withdrawDestinations?: string[];
  /** Recipients paid or withdrawn to before: a new one is flagged in the review. */
  knownRecipients?: import("./recipient-checks").KnownRecipient[];
  /** The account's Ethereum wallets (ethereum-wallets.ts), removed ones without their secret. */
  ethereumWallets?: import("./ethereum-wallets").EthereumWalletRecord[];
  /** App records of a newer version, by field: kept as they came and exported again. */
  newerRecords?: Record<string, unknown>;
  /** Relayer submissions of in-flight actions (in-flight.ts), joined to the wallet's records. */
  notes: OrdinaryNote[];
  activity: Activity[];
  stateChangedAt?: number;
  backupAt?: number;
  transactions?: SubmittedTransaction[];
  paymentPayloads?: Record<string, string>;
  balanceCache?: BalanceCache;
  /**
   * The last live valuation in USD (account-valuation.ts): the Overview's first figure, as the last
   * known balance, until prices and the sync bring the live one. A display estimate kept out of the
   * account's history, so writing it never makes a backup outdated; copies merge newest first.
   */
  lastValuation?: import("./account-valuation").SavedValuation;
}
/** Display-only, stored inside the encrypted account vault. */
export interface BalanceCache {
  /** Receipt-backed display estimate, awaiting the next complete canonical scan. */
  confirmation?: { transactionHash: string; partial: boolean };
  /** True only when this snapshot also finished every encrypted delivery/recovery read. */
  discoveryComplete?: boolean;
  chainId: number;
  deploymentId: string;
  identity: string;
  block: number;
  blockHash: string;
  chainTime: number;
  fetchedAt: number;
  tokens: Pick<TokenState, "token" | "balance" | "shares" | "apr" | "feeBPS">[];
  usdPrices?: import("./prices").UsdPrices;
  /** Last confirmed transfer display; never used for proof or spend selection. */
  transfers?: TransferSummary[];
  /** History verified at this cache's canonical block, ready for offline display. */
  activity?: Activity[];
}
export interface SubmittedTransaction {
  intentId?: string;
  hash: string;
  kind: Activity["kind"] | "approval";
  token: TokenSymbol;
  amount: string;
  detail?: string;
  from: string;
  nonce: number;
  to: string | null;
  data: string;
  value: string;
  submittedAt: number;
  updatedAt?: number;
  fromBlock: number;
  checkedThrough?: number;
  status: "prepared" | "pending" | "confirmed" | "failed" | "cancelled";
  replacementHash?: string;
  confirmedBlock?: number;
  confirmedBlockHash?: string;
  finality?: import("@seal-pool/sdk").InclusionFinality;
}
export interface Session {
  /** Local revocation generation captured before account opening/enrollment. */
  deviceGeneration?: string | null;
  /**
   * Moves each time a merge puts a new vault in place (`replaceVault`): wallets built before it are
   * built again, and their saves merge instead of replacing (wallet-storage.ts).
   */
  accountEpoch: number;
  /** Device-local sync gate; never trusted from an imported account file. */
  accountSyncStatus?: "checking" | "ready" | "incomplete";
  address: string;
  name: string;
  /** Attached only while the transaction wallet matches this account. */
  signer?: Signer;
  /** Optional EVM funding wallet; never determines an independent account's keys. */
  fundingSigner?: Signer;
  encryptionKey: CryptoKey;
  storageKey: string;
  vault: AccountVault;
  locked?: boolean;
  connector?: "local" | "injected" | "walletconnect";
  providerId?: string;
  walletEvents?: WalletEvents;
  releaseLock?: () => void;
  disconnect?: () => Promise<void>;
}
export interface WalletEvents {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (
    event: string,
    listener: (...args: unknown[]) => void,
  ) => unknown;
}
export interface PendingPayment {
  /** The protocol resolves a creation-block witness only when this note is used. */
  needsWitness?: boolean;
  token: TokenSymbol;
  commitment: bigint;
  nullifier: bigint;
  role: "recipient" | "refund";
  createdAt: number;
  availableAt: number;
  txHash: string;
  recipientPayload: string;
  refundPayload: string;
  spent: boolean;
  settledAs?: "claimed" | "reclaimed";
  amount: bigint;
}
export type TransferSummary = Pick<
  PendingPayment,
  | "token"
  | "commitment"
  | "role"
  | "createdAt"
  | "availableAt"
  | "txHash"
  | "spent"
  | "settledAs"
  | "amount"
>;
export interface TokenState {
  token: TokenConfig;
  balance: bigint;
  pendingOutgoing: bigint;
  pendingIncoming: bigint;
  shares: bigint;
  apr: number | null;
  feeBPS: number;
  minimumDeposit: bigint;
  totalAssets: bigint;
  maxWithdraw: bigint;
  notes: OrdinaryNote[];
  pending: PendingPayment[];
}
export interface Snapshot {
  tokens: TokenState[];
  /** History checked against the same canonical scan as the balances. */
  activity?: Activity[];
  block: number;
  chainTime: number;
  fetchedAt: number;
}
export interface TransferFile {
  format: "seal-transfer";
  version: 1;
  chainId: number;
  pool: string;
  scope: string;
  commitment: string;
  recipientPayloadHash: string;
  refundPayloadHash: string;
  recipientPayload?: string;
  refundPayload?: string;
  txHash: string;
}
export interface ProofProgress {
  id: string;
  status: "generating" | "complete" | "failed";
  elapsedMs: number;
  /** Proving and local verification time, excluding loading the prover. */
  provingElapsedMs?: number;
  /** How long proving is expected to take on this device (`estimatedProvingMs`). */
  estimatedComputeMs?: number;
  threads?: number;
  /** Set when the proof runs on one thread: why it does. */
  singleThreadReason?: import("./stark-prover").SingleThreadReason;
  /** `loading`: the prover is being readied; `proving`: the proof itself. */
  phase?: "loading" | "proving";
}
export interface DepositStep {
  step: number;
  total: number;
  kind: "approval" | "deposit" | "permit";
  label: string;
}
export type Progress = (
  message: string,
  proof?: ProofProgress,
  depositStep?: DepositStep,
  /** The stage `PositionWallet` reports, for a deposit's and a private action's steps. */
  stage?: import("./action-progress").WalletStage,
) => void;
