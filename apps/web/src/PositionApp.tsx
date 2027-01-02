import { syncBalances } from "./balance-sync";
import { useMarginBook, useMarginHistory } from "./margin/use-margin-book";
import {
  MarginOverview,
  overviewPositions,
  useMarginTarget,
} from "./margin/MarginOverview";
import { CloseLabel } from "./components/CloseLabel";
import {
  DepositFromExchange,
  depositAddressPosition,
} from "./components/DepositFromExchange";
import { TransactionSuccess } from "./components/TransactionSuccess";
import { ProofStatus, type ProofTiming } from "./components/ProofStatus";
import { SealProgress } from "./components/SealProgress";
import { SubmissionStatus } from "./components/SubmissionStatus";
import { SubmissionControl, type SubmissionState } from "./submission-control";
import {
  SubmissionChoice,
  type SubmissionMethod,
} from "./components/SubmissionChoice";
import {
  useCheckingDepositSponsorship,
  useRelayerAvailability,
  useRelayerConnection,
} from "./components/RelayerStatus";
import { RelayerDownNotice } from "./components/RelayerDownNotice";
import {
  transactionExplorerUrl,
  transactionLink,
} from "./transaction-explorer";
import { AdvancedProofBenchmarks } from "./components/AdvancedProofBenchmarks";
import { RelayersPage } from "./components/RelayersPage";
import {
  RelayerDashboardPanel,
  RelayerSettings,
} from "./components/RelayerSettings";
import {
  AccountOverview,
  AccountPreferences,
  AccountWelcome,
  FirstVisit,
  AccountSignup,
  ActivityPanel,
  ActivityRows,
  ActivityTotals,
  PoolOverview,
  ViewActivity,
} from "./components/AccountSurfaces";
import { AssetPage, useAssetPage } from "./components/AssetPage";
import { QuickActions, useQuickActionPages } from "./components/QuickActions";
import { ActivityDetailView, activityDate } from "./components/ActivityDetail";
import { releasableInFlight } from "./in-flight";
import {
  canonicalContactAddress,
  contactAddressProblem,
  recentRecipients,
  upsertContact,
} from "./contacts";
import {
  SANDBOX_ADDRESS_PROBLEM,
  isSandboxAddress,
  sandboxAddressProblem,
} from "./sandbox-addresses";
import {
  activityAmount,
  activityDetail,
  activitySwap,
  collectRowId,
  ownIndex,
  ownership,
  type DetailContext,
  type DetailFormat,
  type OwnRecords,
  type PoolEventKeys,
} from "./activity-detail";
import { listedAsOrder, summaryRow, swapRow } from "./activity-swaps";
import { blendedAssetApy, formatAssetApy } from "./asset-yield";
import { AssetList, RefreshBalances } from "./components/AssetList";
import { AssetYieldEntry, yieldActionTitle } from "./components/AssetYield";
import { EmptyState } from "./components/EmptyState";
import { StatusPage } from "./components/status/StatusPage";
import { GasStationPage } from "./components/gas-station/GasStationPage";
import { AmlPage } from "./components/AmlPage";
import { GasStationRpcSettings } from "./components/gas-station/GasStationRpcSettings";
import { ProtocolFeesPanel } from "./components/ProtocolFeesPanel";
import {
  TradingSettings,
  useTradingSettings,
} from "./components/TradingSettings";
import { PriceSettings } from "./components/PriceSettings";
import { RpcSettings } from "./components/RpcSettings";
import { SettingsPage } from "./components/SettingsPage";
import { AboutPanel } from "./components/AboutPanel";
import { EthereumWalletsSettings } from "./components/EthereumWallets";
import { keptWallets } from "./ethereum-wallets";
import {
  OrderFillChime,
  playPaymentSound,
  usePaymentSounds,
} from "./payment-sounds";
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AppWallet } from "./app-wallet";
import { deferred } from "./components/deferred";
import { MarketSkeleton } from "./margin/MarketSkeleton";
const LiveMargin = deferred<
  import("react").ComponentProps<typeof import("./margin/LiveMargin").default>
>(
  () => import("./margin/LiveMargin"),
  en("Loading markets…"),
  ({ loop }) => <MarketSkeleton loop={loop} />,
);
import { WALLET_CONNECTION_KEY } from "./wallet-cache";

/**
 * The SEAL app's own wallets (app-wallet.ts): "Connect wallet" there has no extension to reach.
 * The literal test keeps the panel out of the website's bundle (platform/shell.ts).
 */
const AppWalletPanel =
  import.meta.env.VITE_SHELL === "app"
    ? lazy(() => import("./components/AppWalletPanel"))
    : undefined;

/** Sepolia test tokens, in the iPhone app only. The website's are on its public page. */
const TestTokens =
  import.meta.env.VITE_SHELL === "app" &&
  import.meta.env.VITE_CONFIG_URL !== "/mainnet-config.json"
    ? lazy(() =>
        // An extra for testers: the wallet works the same without it.
        import("./testnet/TestTokens").catch(() => ({ default: () => null })),
      )
    : undefined;

/** The wallet this network's account had connected last (wallet-connection.ts), if any. */
function rememberedWalletId(config: Config): string | undefined {
  try {
    const saved = JSON.parse(
      localStorage.getItem(WALLET_CONNECTION_KEY) || "null",
    );
    return saved?.chainId === config.chainId &&
      saved?.deploymentId === config.deploymentId &&
      typeof saved.providerId === "string"
      ? saved.providerId
      : undefined;
  } catch {
    return undefined;
  }
}
import {
  PositionFundsEntry,
  fundsActionTitles,
  type FundsAction,
} from "./components/PositionFundsEntry";
import { PositionReceiveDialog } from "./components/PositionReceiveDialog";
import { PositionPaymentRequest } from "./components/PositionPaymentRequest";
import {
  ActionReview,
  PendingValue,
  type ActionReviewDetails,
  type ReviewChoice,
} from "./components/FundsReview";
import { CopyButton } from "./components/CopyButton";
import { ShareButton } from "./components/ShareButton";
import {
  paymentFileDownload,
  sharePaymentFile,
  type PaymentFileDownload,
} from "./payment-share";
import {
  TransfersPage,
  type TransferRow,
  type TransferStatus,
} from "./components/transfers/TransfersPage";
import { readAddressLink } from "./address-link";
import { readPaymentRequest } from "./payment-request";
import { networkName } from "./network";
import { transferDeliveryEnabled } from "./transfer-delivery";
import { useSealOwners } from "./seal-owners";
import { usePaymentAlerts } from "./use-payment-alerts";
import {
  markPaymentsSeen,
  unmarkPaymentSeen,
  type ArrivedPayment,
} from "./payment-arrivals";
import { PaymentNotice } from "./components/PaymentNotice";
import { AccountNotification } from "./components/AccountNotification";
import {
  CLAIM_FEE_NOTE,
  CLAIM_QUOTE_WAIT_MS,
  fundedClaimFee,
  paymentPlan,
  paymentTerms,
} from "./send-fees";
import { accountRpc, assertWalletFork } from "./rpc";
import { canSkipAccountSync } from "./account-polling";
import { detectPermit } from "./permit-detection";
import { totalBalances } from "./address-wallets";
import {
  consumeRpcSettingsReturn,
  pendingRpcSettingsReturn,
} from "./rpc-preferences";
import { ReceiveAddresses, ownerSummary } from "./components/ReceiveAddresses";
import {
  DEFAULT_SEND_KIND,
  SendOptions,
  sendMethod,
  type SendKind,
  type SendMode,
} from "./components/SendOptions";
import { ClaimLinkPanel } from "./components/ClaimLinkPanel";
import {
  SealAddressChip,
  addressName,
  sealAddressLabel,
  type KnownAddress,
} from "./components/SealAddressChip";
import {
  LINK_DEFAULT_MINUTES,
  linkCapError,
  linkExpiry,
  linkExpiryError,
} from "./payment-links";
import { knownRecipient } from "./outgoing-payments";
import {
  expiryInMinutes,
  orderExpiryFromMinutes,
} from "./components/OrderExpiryField";
import {
  PositionSwapTicket,
  type SwapRelayFee,
  type TicketMode,
  type SwapInputs,
} from "./components/PositionSwapTicket";
import { MakerFailedNotice, darkPoolReview } from "./components/RfqRoute";
import { RfqMakersPanel } from "./components/rfq/RfqMakersPanel";
import { MAKER_DID_NOT_SETTLE, RFQ_STAGE_TEXT, offerLive } from "./rfq-route";
import { RfqSteps } from "./components/RfqSteps";
import { MarketSwapStatus } from "./components/MarketSwapStatus";
import {
  marketSwapTitle,
  orderReviewNote,
  orderSchedule,
  setMarketSwap,
  showMarketSwap,
  startMarketSwap,
  useMarketSwap,
} from "./market-swap";
import { useMarketSwapFeed } from "./use-market-swap";
import { makerFailureText } from "./rfq-client";
import { useRfqRoute, type DarkPoolSale } from "./use-rfq-route";
import {
  oneProofAmount,
  quoteSplit,
  rootPricedRelay,
  spendNotes,
  splitFeeHold,
  splitsFirst,
} from "./order-notes";
import { orderFunding } from "./order-funding";
import { LimitHoldNote } from "./components/LimitHoldNote";
import { orderPreparation, type HoldReason } from "./order-preparation";
import {
  notesSignature,
  optionalBatchQuote,
  reviewSyncPlan,
} from "./review-sync";
import { untilAborted } from "./until-aborted";
import { useProofWarmup } from "./use-proof-warmup";
import { OptimisticProofs } from "./optimistic-proof";
import { belowMarketText, swapQuoter } from "./position-swap-quote";
import { limitReceive, marketReceive, rfqReceive } from "./trade-receive";
import { DepositSteps } from "./components/DepositSteps";
import { ActionSteps } from "./components/ActionSteps";
import { AutoCollectStatus } from "./components/AutoCollectStatus";
import {
  PaymentTooSmall,
  collectWaits,
  useAutoCollect,
  useAutoCollectPreference,
} from "./use-auto-collect";
import { collected, collectStatusText, worthCollecting } from "./auto-collect";
import {
  actionSent,
  actionStepIndex,
  failAction,
  readActionProgress,
  setActionProgress,
  startActionProgress,
  updateActionProgress,
  useActionProgress,
  UNDELIVERED,
  walletStage,
} from "./action-progress";
import {
  confirmAction,
  deliverMemo,
  walletPaymentUndelivered,
} from "./payment-delivery";
import { useRelayStatus } from "./use-relay-status";
import {
  advanceDeposit,
  walletDepositStage,
  type DepositTracker,
} from "./deposit-stages";
import { OrdersPanel, type OrderRow } from "./components/trade/OrdersPanel";
import { bookFromOrders } from "./components/trade/order-book";
import { mergeOrders, orderHistoryRows, orderState } from "./order-history";
import { useIntentBook } from "./use-intent-book";
import { POOL_ACTIVITY_LIMIT, usePoolHistory } from "./use-pool-history";
import { publicActionRow, usePublicActions } from "./public-pool-actions";
import { useNoteArrivals } from "./note-arrivals";
import { formatAssetUnits } from "./assets";
import type { PoolEvent } from "./shield-guidance";
import {
  ShieldPage,
  useShieldDepositFocus,
} from "./components/shield/ShieldPage";
import { PositionTestTokens } from "./components/PositionTestTokens";
import { isLocalConfig, mockSepoliaDeployment } from "./config";
import { useDeployments } from "./deployment-context";
import { useAppUpdate } from "./app-updates";
import {
  balanceSync,
  lastDepositOf,
  overviewStatus,
  poolNotes,
  privacyHint,
  sinceLastDeposit,
  type PoolNotes,
} from "./overview-status";
import { PrivacySummary } from "./components/PrivacySummary";
import { useBootHold } from "./boot-hold";
import { DeferredEth } from "./components/DeferredEth";
import { batchPayoutDeferred } from "./deferred-payout";
import { HistoryNotice } from "./components/HistoryNotice";
import {
  ArrowRight,
  ChevronDown,
  Clock3,
  Link2,
  LockKeyhole,
  QrCode,
  RefreshCw,
  Wallet as WalletIcon,
} from "lucide-react";
import { illustrations } from "../../shared/illustrations";
import { AppShell } from "./components/AppShell";
import {
  ConnectedWalletButton,
  ConnectWalletButton,
} from "./components/ConnectedWalletButton";
import { Modal } from "./components/Modal";
import type { Page } from "./components/navigation";
import { TokenBadge } from "./components/TokenBadge";
import {
  IdleAaveBalances,
  idleAaveTotals,
} from "./components/IdleAaveBalances";
import { idleAaveSplit } from "./idle-aave-split";
import {
  SentPaymentsTable,
  type SentPaymentRow,
} from "./components/transfers/SentPaymentsTable";
import { BalanceCard } from "./components/BalanceCard";
import { GrowthPanel } from "./components/GrowthPanel";
import { usePositionMarkets } from "./use-position-markets";
import { useUsdPrices } from "./prices";
import { tradeValue } from "./components/TradeUsd";
import { PoolBalanceCard } from "./components/PoolBalanceCard";
import { poolAssetGroups } from "./pool-assets";
import { useWalletBalances } from "./use-wallet-balances";
import { useWalletNetworkSwitch } from "./use-wallet-network-switch";
import {
  balanceCardValuation,
  portfolioValuation,
  useRefreshWhenStale,
} from "./portfolio-valuation";
import { useLastValuation } from "./saved-valuation";
import { ASSETS, type TokenSymbol } from "./assets";
import { preferredSwapToken } from "./swap-asset";
import { formatSwapAmount } from "./swap-amount";
import { orderTerms, reviewAmount } from "./order-terms";
import {
  capAmountText,
  formatTokenAmount,
  positionShareUnits,
  positionSharesText,
  type AmountRounding,
  type ShareRate,
} from "./token-amount";
import { useTheme } from "./use-theme";
import {
  Contract,
  formatUnits,
  parseUnits,
  type Signer,
  type BrowserProvider,
} from "ethers";
import type { PoolPosition } from "./types";
import {
  FRESH_ROOT_BATCH_WINDOW,
  SEAL_POOL,
  isEth,
  relayOperation as relayOperationOf,
  payoutAssets,
  readPayoutPreview,
  readPayoutQuote,
  type BatchSlotQueued,
  type BatchTier,
  type BatchWindow,
  type IntentRequest,
  type PositionActionRelay,
  type RelayStatus,
} from "@seal-pool/sdk/stark";
import {
  SealAccountWallet as PositionWallet,
  hex32,
  type AccountNote,
  type IntentRow,
} from "./seal-account";
import {
  batchFollower,
  batchRelay,
  batchRelays,
  batchRoute,
  createSealAccount,
  fundsRelay,
  memoStoreFor,
  memoUndelivered,
  poolHistoryFor,
  type BatchRoute,
} from "./seal-wallet";
import {
  GroupSend,
  type GroupSendHost,
} from "./components/transfers/GroupSend";
import {
  BATCH_LINK_NOTICE,
  batchActionTitle,
  batchQueuedResult,
  batchRouteOffered,
  batchTerm,
  batchSettledNotice,
  quoteBook,
  savingPercent,
  sendNowReview,
  sentNowResult,
  SEVERAL_HINT,
  slotHold,
  slotWindows,
  isPendingBatchWait,
  type BatchQuoteView,
  type HoldingSpend,
  type BatchSlotLabel,
  type ChoiceReview,
  type SettlementOffer,
} from "./batch-settlement";
import { useBatchWaits, type BatchWaitRow } from "./use-batch-waits";
import { useRelayBatch } from "./relay-batch";

/** How often Activity reads the relayer's queue again while a slot waits for its batch. */
const BATCH_QUEUE_MS = 30_000;
/** How long "Send to several" shows the fees of one batch answer before asking again. */
const GROUP_QUOTES_MS = 30_000;
import { BatchWaits } from "./components/BatchWaits";
import {
  depositSponsorshipUnavailable,
  executeSealSponsoredDeposit,
  reviewSealSponsoredDeposit,
} from "./seal-sponsored-deposit";
import { checkDepositAddresses } from "./deposit-screening";
import { depositGate, recoveryKept } from "./account-root";
import { landingDraftStep, readLandingDraft } from "./landing-draft";
import { recipientCheck } from "./recipient-checks";
import { recentWithdrawDestinations } from "./withdraw-destination-list";
import { rememberWithdrawDestination } from "./withdraw-destinations";
import { exitWarnings, WITHDRAWAL_HISTORY_NOTICE } from "./exit-linkage";
// Share/asset previews from public totals: no user amount ever goes to the node.
import {
  convertToAssets,
  poolPreviewRedeem,
  previewDeposit,
  previewRedeem,
  previewWithdraw,
  vaultTotals,
  type VaultTotals,
} from "./vault-math";
import { readRates, saveRates, savedBalances } from "./saved-balances";
import {
  connectLocal,
  connectInjected,
  unlockWallet,
  ensureWalletNetwork,
  refreshWalletProvider,
  type ConnectedWallet,
} from "./wallet";
import {
  AccountDock,
  type AccountPanel,
} from "./components/account/AccountDock";
import { AccountSecuritySettings } from "./components/account/AccountSecuritySettings";
import { AccountSwitcher } from "./components/account/AccountSwitcher";
import { LockedAccount } from "./components/account/LockedAccount";
import { NotificationsMenu } from "./components/account/NotificationsMenu";
import { RecoveryNotice } from "./components/account/RecoveryNotice";
import { BackupReminder } from "./components/BackupReminder";
import { PaymentFileButton } from "./components/PaymentFileButton";
import { PaymentDocument } from "./components/PaymentDocument";
import { appShell, iPhoneApp } from "./platform/shell";
import { useMacApp } from "./platform/use-mac-app";
import { usePhoneLayout, usePhonePage } from "../../shared/use-phone-layout";
import { useAutoBackup } from "./account-auto-backup";
import { CombineNotesCard } from "./components/CombineNotesCard";
import {
  collectionSummary,
  combineSteps,
  combinedText,
  positionNotes,
} from "./combine-notes";
import type { UnfinishedCombine } from "./combine-notes";
import { PositionConversionEntry } from "./components/PositionConversionEntry";
import { ClearAccountData } from "./components/account/ClearAccountData";
import { downloadAccountFile } from "./components/account/account-actions";
import { isWalletNotice, PaymentCancelledError } from "./wallet-errors";
import {
  OfflineError,
  RpcsUnavailableError,
  errorText,
  RELAYER_DOWN,
  RELAYER_UNREACHABLE,
  RelayerUnreachableError,
  viaRelayer,
} from "./errors";
import { saveVault } from "./storage";
import { useAccountAccess } from "./use-account-access";
import {
  internetAvailable,
  setConnectivityHosts,
  useOnlineStatus,
} from "./use-online-status";
import { startWork, whileWorking, workRunning } from "./account-session";
import {
  discoverWallets,
  selectedInjectedWallet,
  useInjectedWallets,
  type InjectedWallet,
} from "./injected-wallets";
import {
  datedDownloadName,
  downloadText,
  parsePaymentAddress,
  paymentAddress,
} from "./files";
import {
  paymentFileText,
  paymentLinkFragment,
  paymentLinkUrl,
  readPaymentLinkHash,
  readPaymentText,
  type LinkedPayment,
} from "./seal-payments";
import type { PositionPaymentFile as SealPaymentFile } from "@seal-pool/sdk/stark";
import {
  MARKET_NOT_LISTED,
  publishSealIntent,
  readSealBook,
  sealMarketReady,
} from "./seal-market";
import {
  ORDER_NOT_SENT,
  ORDER_NOT_SENT_TITLE,
  resumeOrders,
} from "./order-resume";
import { aaveExitProblem } from "./aave-exit";
import { preferEarning } from "./aave-payout";
import {
  DEFERRED_RESULT,
  settledWithdrawal,
  WITHDRAWAL_DEFERRED,
  withdrawalAmount,
  withdrawalRequest,
} from "./withdrawal";
import {
  freeFunds,
  positionFunds,
  sendFrom,
  type InFlightHold,
} from "./position-funds";
import {
  forgetWallet,
  rememberWallet,
  restoreWallet,
  type WalletLink,
} from "./wallet-connection";
import {
  DEFAULT_INTENT_TIMEOUT_MINUTES,
  intentTimeoutMinutes,
} from "./intent-timeout";
import type { Activity, Config, Progress, Session } from "./types";
import { dateLocale, en, plural, say, t } from "../../shared/i18n/core";
import { Rich } from "../../shared/i18n/Rich";
import { useLocale } from "./language";
import "./position-app.css";

/**
 * A wallet with no ETH can't pay a network fee. Read through the wallet's own
 * provider; when that read fails, the wallet says so itself on confirmation.
 */
async function walletHasGas(connection: ConnectedWallet) {
  try {
    const provider = connection.signer.provider;
    return !provider || (await provider.getBalance(connection.address)) > 0n;
  } catch {
    return true;
  }
}
/** The payment link this tab is holding, until it is claimed or dismissed. */
const CLAIM_KEY = "seal:claim-link";
const PAYMENT_LINK_KEY = "seal:payment-link";
const label = (p: PoolPosition) =>
  `${p.symbol} · ${p.mode === "idle" ? "Idle" : "Aave"}`;
const shownLabel = (p: PoolPosition) =>
  p.mode === "idle"
    ? t("{symbol} · Idle", { symbol: p.symbol })
    : t("{symbol} · Aave", { symbol: p.symbol });
/** Text inside a review kept in state: read again when the language changes. */
function Live({ text }: { text: () => ReactNode }) {
  useLocale();
  return <>{text()}</>;
}
const liveLabel = (p: PoolPosition) => <Live text={() => shownLabel(p)} />;
const pages = [
  "overview",
  "shield",
  "swap",
  "notes",
  "activity",
  "pool",
  "settings",
  "relayers",
  "status",
  "gas",
  "aml",
] as const;
const actionCopy = {
  deposit: "Shield",
  withdraw: "Unshield",
  convert: en("Convert idle / Aave"),
  order: "Swap",
  send: "Send privately",
} as const;
type Operation = keyof typeof actionCopy;
/**
 * Open orders an account keeps at once, as the Orders panel counts them ("0 of 31"): the hub's
 * slot count, one kept for the account's own state. The app holds the hash-based pool to it too.
 */
const ORDER_SLOTS = 32;
const WITHDRAWAL_PUBLIC = en(
  "The withdrawal address and amount are public onchain.",
);
const LINK_NOTE = en(
  "Anyone with the link can claim it. You can cancel it until then, and SEAL won’t claim it after it expires. Unclaimed after 7 days, you can also reclaim it.",
);
const shareRateOf = (
  p: PoolPosition,
  read: ShareRate | undefined,
): ShareRate | undefined =>
  read ??
  (p.mode === "idle"
    ? { assets: 1n, shares: 1n, shareDecimals: p.decimals }
    : { assets: 0n, shares: 0n, shareDecimals: shareDecimalsOf(p) });
/** A limit order on funds no committed root holds yet, with no wallet to commit one first. */
/** A split's notes are always new, so the order after it needs a commit only a wallet sends. */
const LIMIT_SPLIT_NEEDS_WALLET = en(
  "Connect a wallet to place this limit order. Splitting your balance first makes new funds, and a wallet must commit them on chain before the order can wait for a fill. Or hold the whole balance instead.",
);
const REFRESH_NEEDS_WALLET = en(
  "A maker you asked for a private quote saw the notes that would pay for this order. Connect a wallet with a little ETH to pay the network fee for refreshing them first.",
);
const LIMIT_NEEDS_WALLET = en(
  "Connect a wallet to place a limit order with funds that just arrived, or place it in a few minutes.",
);
/** A wallet's spendable shares of `position`, as last synced. */
/** What actions in flight spend beyond their change: shown on the Overview as pending. */
const leavingOf = (hold: InFlightHold | undefined) =>
  hold && hold.assets > hold.change ? hold.assets - hold.change : 0n;
/** The shares of a position a new action may spend now: no open order holds them, and no action
 * in flight spends them. */
const freeShares = (wallet: PositionWallet, position: string) =>
  wallet.collectable
    .filter((n) => n.note.asset === BigInt(position))
    .reduce((sum, n) => sum + n.note.value, 0n);
const MARKET_ORDER_LIFETIME_SECONDS = 300;
/** Check for new notes about once a block. Returning to the tab always syncs. */
const BACKGROUND_SYNC_MS = 15_000;
/** An expired order the last sync saw open: synced again each block, for five minutes at most. */
const LAPSED_SYNC_MS = 12_000;
const LAPSED_SYNC_FOR_MS = 5 * 60_000;
/** How long the overview shows the party seal after a deposit. */
const DEPOSIT_PARTY_MS = 60_000;
/** An account never valued, still without a first price after this long: the card says so. */
const SLOW_FIRST_PRICE_MS = 8_000;
/**
 * A position's share decimals: its token's for an idle position (one share per unit), six more for
 * an Aave position (the pool's virtual shares, `VIRTUAL_SHARES`).
 */
function shareDecimalsOf(position: PoolPosition) {
  return position.decimals + (position.mode === "aave" ? 6 : 0);
}

export function PositionApp({
  config,
  initialWallet,
}: {
  config: Config;
  initialWallet?: WalletLink;
}) {
  const positions = config.walletDeployment!.positions;
  const mockMarkets = config.walletDeployment!.mockMarkets;
  const deploymentContext = useDeployments();
  const deployments = deploymentContext?.catalog.deployments ?? [];
  const guardSwitch = deploymentContext?.guardSwitch;
  const mintableSepolia =
    config.chainId === 11155111 && !config.local
      ? mockSepoliaDeployment(deployments)
      : undefined;
  const trading = useTradingSettings(
    false,
    !!config.sealPool?.marginAdapters?.length && !iPhoneApp(),
  );
  const [page, setPage] = useState<Page>(() => {
    // Saving a custom RPC or relayer reloads the app; it reopens on Settings.
    // Only read here: a render that suspends runs this again before it commits.
    const back = pendingRpcSettingsReturn();
    const requested = new URLSearchParams(location.search).get("page");
    if (requested === "pool-activity") return "activity";
    if (
      (requested === "margin" || requested === "leverage") &&
      trading[requested]
    )
      return requested;
    return requested === "settings" ||
      requested === "notes" ||
      requested === "relayers" ||
      requested === "status" ||
      requested === "gas" ||
      requested === "aml"
      ? requested
      : back
        ? "settings"
        : "overview";
  });
  useEffect(() => {
    if ((page === "margin" || page === "leverage") && !trading[page])
      setPage("overview");
  }, [page, trading.margin, trading.leverage]);
  useEffect(() => {
    consumeRpcSettingsReturn();
  }, []);
  /** The landing page's "Continue in the app" draft: it fills a form, never submits one. */
  const [landingDraft, setLandingDraft] = useState(() =>
    readLandingDraft(
      location.hash,
      positions.map((p) => p.symbol as TokenSymbol),
    ),
  );
  const landingPrompted = useRef(false);
  useEffect(() => {
    // Read once: a reload or Back never fills the form again.
    if (landingDraft)
      history.replaceState(
        history.state,
        "",
        location.pathname + location.search,
      );
  }, []);
  const [theme, setTheme] = useTheme();
  /** The open order whose cancel options are shown in the dock. */
  const [cancelling, setCancelling] = useState<string>();
  // The remaining legacy relay flows need hash-based transports of their own.
  const positionRelayConfigured = false;
  /** Limit orders are intents: proved here, listed by the order hub, filled by any solver. */
  const intentAdapter = config.walletDeployment?.intents;
  const intentsAvailable = Boolean(intentAdapter && config.relayerUrl);
  const relayAvailable = intentsAvailable;
  /** Payments go to the recipient through the relayer archive; files stay the fallback. */
  const automaticDelivery = transferDeliveryEnabled(config);
  const [intentRows, setIntentRows] = useState<IntentRow[]>([]);
  const ownIntents = useMemo(
    () => new Set(intentRows.map((row) => row.id.toLowerCase())),
    [intentRows],
  );
  const ownOpenIntents = useMemo(
    () =>
      intentRows
        .filter((row) => row.status === "open")
        .map((row) => ({ id: row.id, terms: row.terms })),
    [intentRows],
  );
  const publicBook = useIntentBook(
    config,
    intentsAvailable && page === "swap",
    ownIntents,
    ownOpenIntents,
  );
  const conversionRelayConfigured = Boolean(
    config.sealPool?.convertAdapter &&
      config.relayerUrl &&
      config.relayerSubmissionKey,
  );
  const canRelayConversion = useRelayerAvailability(
    "convert",
    conversionRelayConfigured,
  );
  const [conversionPreference, setConversionPreference] =
    useState<SubmissionMethod>();
  const conversionMethod =
    conversionPreference ?? (canRelayConversion ? "relayer" : "wallet");
  const fundsRelayConfigured = Boolean(
    config.sealPool && config.relayerUrl && config.relayerSubmissionKey,
  );
  const canRelaySend = useRelayerAvailability("transfer", fundsRelayConfigured);
  const canRelayWithdraw = useRelayerAvailability(
    "withdraw",
    fundsRelayConfigured,
  );
  const canRelayConsolidate = useRelayerAvailability(
    "consolidate",
    fundsRelayConfigured,
  );
  const [fundsPreferences, setFundsPreferences] = useState<
    Partial<Record<FundsAction, SubmissionMethod>>
  >({});
  /** Sponsored deposits: the funding wallet signs, the intent service pays the gas. */
  const sponsoredDeposits = Boolean(
    config.sealPool?.depositAdapter &&
      config.relayerUrl &&
      config.relayerSubmissionKey,
  );
  const canRelayDeposit = useRelayerAvailability("deposit", sponsoredDeposits);
  const fundsMethods = {
    send: fundsPreferences.send ?? (canRelaySend ? "relayer" : "wallet"),
    withdraw:
      fundsPreferences.withdraw ?? (canRelayWithdraw ? "relayer" : "wallet"),
  } as const;
  const canSponsorCollection = useRelayerAvailability(
    "collection",
    positionRelayConfigured,
  );
  /** The relayer didn't answer its last check: what it would send needs a wallet, or a wait. */
  const relayerConnection = useRelayerConnection();
  const checkingSponsorship =
    useCheckingDepositSponsorship(config) && fundsPreferences.deposit !== "wallet";
  const poolTip = useRef(relayerConnection.tip);
  poolTip.current = relayerConnection.tip;
  const relayerDown =
    relayerConnection.configured && relayerConnection.status === "Offline";
  const working = useRef(false);
  /** An automatic move to the main balance holds the account for a moment. */
  const movingRef = useRef(false);
  // This tab keeps the account (no auto-lock close, no handoff, no switch) while an action runs:
  // one through `run`, or work started on its own (`startWork`: "Send to several").
  const access = useAccountAccess(
    config,
    () => !working.current && !workRunning(),
  );
  useAutoBackup(config, access.session);
  const [activeAccount, setActiveAccount] = useState<{
    session: Session;
    wallet: PositionWallet;
  }>();
  const active =
    activeAccount?.session === access.session ? activeAccount : undefined;
  const session = active?.session;
  const detail = useAssetPage(page === "overview" ? session : undefined);
  const wallet = active?.wallet;
  // Wallets this account withdrew to lately: in its vault, never shared with another account.
  const recentDestinations =
    session && !session.locked ? recentWithdrawDestinations(session.vault) : [];
  const rememberDestination = (address: string) => {
    if (session && !session.locked)
      void rememberWithdrawDestination(session, address).catch(() => {});
  };
  // When the next open order expires, refresh the orders quietly: it leaves
  // Open orders for the history without a click or a progress panel. Its notes
  // are free again once a sync sees a block past its expiry, so while an order
  // the last sync saw open has lapsed, the account syncs quietly each block
  // until one does, and "in orders" lets go of them.
  useEffect(() => {
    if (!wallet) return;
    const now = Date.now();
    const next = intentRows
      .filter((row) => row.status === "open")
      .map((row) => Number(row.terms.expiresAt) * 1000)
      .filter((at) => at > now)
      .sort((a, b) => a - b)[0];
    const lapsed = intentRows.some((row) => {
      const at = Number(row.terms.expiresAt) * 1000;
      return (
        row.status === "open" && at <= now && now - at < LAPSED_SYNC_FOR_MS
      );
    });
    if (next === undefined && !lapsed) return;
    const timer = setTimeout(
      () => {
        // Offline: still re-render so the order reads as expired.
        const shown = () => {
          if (mount.current) setIntentRows((rows) => [...rows]);
        };
        if (
          lapsed &&
          session &&
          !session.locked &&
          !working.current &&
          !pendingSync.current
        ) {
          void refresh(wallet, session).catch(shown);
          return;
        }
        void wallet
          .intents()
          .then((rows) => {
            if (mount.current) setIntentRows(rows);
          })
          .catch(shown);
      },
      Math.min(
        lapsed ? LAPSED_SYNC_MS : Infinity,
        next === undefined ? Infinity : next - now + 1500,
        2 ** 31 - 1,
      ),
    );
    return () => clearTimeout(timer);
  }, [intentRows, wallet, session]);
  // The market swap the Swap page follows: its fill from the adapter's events, its listing from
  // the relayer's book, its transaction and the balance from the account's sync.
  const marketSwap = useMarketSwap();
  const orderChime = useMemo(() => new OrderFillChime(), [wallet]);
  useEffect(() => {
    if (orderChime.update(intentRows)) playPaymentSound();
  }, [intentRows, orderChime]);
  useMarketSwapFeed({
    wallet,
    rows: intentRows,
    setRows: (rows) => {
      if (mount.current) setIntentRows(rows);
    },
    book: publicBook,
    idle: () => !working.current && !pendingSync.current,
    sync: () =>
      wallet && session && !session.locked
        ? refresh(wallet, session)
        : undefined,
  });
  const [hidden, setHidden] = useState(false);
  const [celebration, setCelebration] = useState(0);
  /** When a deposit last completed: the overview shows the party seal for a minute after it. */
  const [celebratedAt, setCelebratedAt] = useState(0);
  useEffect(() => {
    if (!celebratedAt) return;
    const timer = setTimeout(() => setCelebratedAt(0), DEPOSIT_PARTY_MS);
    return () => clearTimeout(timer);
  }, [celebratedAt]);
  usePaymentSounds();
  const [years, setYears] = useState(0.5);
  const [monthly, setMonthly] = useState(0);
  const viewingPortfolio = page === "overview";
  const valuationEnabled = (viewingPortfolio && !!session) || page === "pool";
  const markets = usePositionMarkets(config, valuationEnabled, page === "pool");
  const {
    prices,
    unlisted: unlistedPrices,
    refresh: refreshPrices,
  } = useUsdPrices(
    valuationEnabled ||
      page === "swap" ||
      (page === "notes" && !!session) ||
      // The deposit's assets are ordered by value.
      page === "shield",
    config,
  );
  const [connection, setConnection] = useState<ConnectedWallet>();
  /** The SEAL app's wallets, open while the account is unlocked, and their panel. */
  const [appWallets, setAppWallets] = useState<AppWallet[]>([]);
  const [appWalletPanel, setAppWalletPanel] = useState(false);
  const connectionNow = useRef(connection);
  connectionNow.current = connection;
  // The account sync already read the complete public log for this deployment.
  const poolHistory = usePoolHistory(
    config,
    wallet?.options.chainId === BigInt(config.chainId) &&
      wallet.options.pool.toLowerCase() === config.pool.toLowerCase()
      ? wallet.view
      : undefined,
    page === "shield" || page === "activity",
  );
  // The overview's side card: rare release news, and the account's privacy
  // counted from the pool logs its own sync already read (no extra requests).
  const appUpdate = useAppUpdate(config);
  const syncedLogs = wallet?.view?.logs;
  /** When funds of each asset last came into this account, for the Shield page's timing. */
  const noteArrivals = useNoteArrivals(
    wallet,
    session?.vault.activity,
    positions,
    config.walletDeployment,
  );
  /** The account's latest deposit: the privacy summary counts the pool's notes after it. */
  const lastDeposit = lastDepositOf(session?.vault.activity);
  const lastDepositTx = lastDeposit?.txHash || undefined;
  const syncedNotes = useMemo(
    () => poolNotes(syncedLogs ?? [], lastDepositTx),
    [syncedLogs, lastDepositTx],
  );
  /** The account step open in the side dock: unlock, setup, restore… */
  const [accountPanel, setAccountPanel] = useState<AccountPanel>();
  const [signupStarted, setSignupStarted] = useState(false);
  /**
   * The SEAL app: how many account copies it keeps (account-folder-backup.ts). A copy with no
   * saved account (the app's web storage was cleared) still counts as an account here.
   */
  const [appCopies, setAppCopies] = useState<number>();
  const savedCount = access.accounts.length;
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app") return;
    let live = true;
    void import("./platform/native")
      .then((native) => native.accountCopies())
      .then(
        (names) => live && setAppCopies(names?.length ?? 0),
        () => live && setAppCopies(0),
      );
    return () => {
      live = false;
    };
  }, [savedCount]);
  /**
   * The SEAL app's wallets open with the account and close when it locks (app-wallet.ts); the
   * one connected before connects again. A closed one's connection drops, and is remembered.
   */
  const walletSession =
    access.session?.vault.access && !access.session.locked
      ? access.session
      : undefined;
  const walletSessionNow = useRef(walletSession);
  walletSessionNow.current = walletSession;
  /** The open wallets by id, for the account and chain they were opened for. */
  const openAppWallets = useRef({
    context: "",
    byId: new Map<string, AppWallet>(),
  });
  /** The kept wallets, as a key: a sync or a save that changes them opens or closes some. */
  const keptWalletsKey = keptWallets(walletSession?.vault.ethereumWallets)
    .map((record) => `${record.address}:${record.kind}`)
    .join(",");
  const [, setWalletRevision] = useState(0);
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app") return;
    const session = walletSessionNow.current;
    const open = openAppWallets.current;
    const context = session ? `${session.address}:${config.chainId}` : "";
    if (open.context !== context || !session) {
      for (const wallet of open.byId.values()) wallet.injected.provider.close();
      open.byId.clear();
      open.context = context;
      setAppWallets([]);
    }
    if (!session) return;
    let live = true;
    void Promise.all([import("./app-wallet"), import("./private-account")])
      .then(async ([wallets, account]) => {
        await wallets
          .adoptEarlyWallets(session, () => account.recoveryPhrase(session))
          .catch(() => {});
        if (!live || open.context !== context) return;
        const records = session.vault.ethereumWallets ?? [];
        const list: AppWallet[] = [];
        for (const record of keptWallets(records)) {
          const id = wallets.appWalletId(record.address);
          let wallet = open.byId.get(id);
          if (!wallet)
            try {
              wallet = wallets.openWallet(
                record,
                config.chainId,
                () => accountRpc(config),
                config.tokens,
              );
              open.byId.set(id, wallet);
            } catch {
              continue;
            }
          list.push(wallet);
        }
        for (const [id, wallet] of open.byId)
          if (!list.includes(wallet)) {
            wallet.injected.provider.close();
            open.byId.delete(id);
          }
        setAppWallets(list);
        const again = list.find(
          (wallet) => wallet.injected.id === rememberedWalletId(config),
        );
        if (again && !connectionNow.current) connectWallet(again.injected);
      })
      .catch(() => {
        /* No wallets until the next unlock. */
      });
    return () => {
      live = false;
    };
    // The account's identity and key and its kept wallets, not each new session object a sync makes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    walletSession?.address,
    walletSession?.encryptionKey,
    config,
    keptWalletsKey,
  ]);
  useEffect(
    () => () => {
      for (const wallet of openAppWallets.current.byId.values())
        wallet.injected.provider.close();
    },
    [],
  );
  useEffect(() => {
    if (!appShell || !connection?.providerId?.startsWith("app:")) return;
    if (
      !appWallets.some((wallet) => wallet.injected.id === connection.providerId)
    )
      setConnection(undefined);
  }, [appWallets, connection]);
  /** Deposit was asked for before an account was open: it opens once one is. */
  const depositAfterAccount = useRef<"create" | "unlock" | undefined>(
    undefined,
  );
  const pendingProceeds = useRef<
    { token: string; amount: string; owner?: string } | undefined
  >(undefined);
  const { focusDeposit, showDeposit } = useShieldDepositFocus();
  const quickPages = useQuickActionPages(page, navigate);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [requestError, setError] = useState<
      string | { sync: string; asked?: boolean }
    >("");
  // A read and a submitted transaction can report the same RPC timeout. A
  // successful balance check resolves only the warning from the read.
  const error =
    typeof requestError === "string" ? requestError : requestError.sync;
  const online = useOnlineStatus();
  useEffect(
    () =>
      setConnectivityHosts(
        [
          config.rpcUrl,
          ...(config.rpcFallbacks ?? []),
          ...(config.relayerUrl ? [config.relayerUrl] : []),
        ].filter((url) => /^https?:/.test(url)),
      ),
    [config],
  );
  const [syncFailure, setSyncFailure] = useState<
    "offline" | "rpcs" | "other"
  >();
  /** `asked`: the person pressed refresh, so a page without the balance card says it too. */
  function showSyncError(failure: unknown, asked = false) {
    setSyncFailure(
      failure instanceof OfflineError
        ? "offline"
        : failure instanceof RpcsUnavailableError
          ? "rpcs"
          : "other",
    );
    const sync = errorText(failure);
    setError((previous) =>
      typeof previous === "string" && previous ? previous : { sync, asked },
    );
  }
  function clearSyncError() {
    setSyncFailure(undefined);
    setError((previous) => (typeof previous === "string" ? previous : ""));
  }
  /** The running job only opens or syncs the account: the pages stay open to navigation meanwhile. */
  const [busyNavigable, setBusyNavigable] = useState(false);
  /** `busyNavigable` for code that runs before the next render (`prepareReview`). */
  const busyNavigableRef = useRef(false);
  /** A review asked for while the account opened or synced: prepared once that job ends. */
  const reviewAfterJob = useRef<() => void>(undefined);
  const { balances: walletBalances, status: walletBalanceStatus } =
    useWalletBalances(
      connection,
      config,
      page === "shield"
        ? positions.filter(
            (p, i) => positions.findIndex((q) => q.symbol === p.symbol) === i,
          )
        : undefined,
      {
        enabled: page === "shield" || connection?.connector === "injected",
        busy,
      },
    );
  const walletNetworkSwitch = useWalletNetworkSwitch(
    connection,
    config,
    (wallet) => {
      setConnection((current) =>
        current === wallet ? refreshWalletProvider(current, config) : current,
      );
    },
  );
  /** The browser wallet's own prompt is open (connectWallet). */
  const [walletConnecting, setWalletConnecting] = useState(false);
  const [walletDisconnected, setWalletDisconnected] = useState(false);
  const walletSelection = useRef(0);
  /** Several browser wallets and none chosen yet: the wallet pill lists them. */
  const [choosingWallet, setChoosingWallet] = useState(false);
  const injectedWallets = useInjectedWallets();
  const [progressTitle, setProgressTitle] = useState("");
  const [proofs, setProofs] = useState<ProofTiming[]>([]);
  const [executingReview, setExecutingReview] = useState(false);
  const [submission, setSubmission] = useState<SubmissionState>();
  const [submissionTime, setSubmissionTime] = useState(() => Date.now() / 1000);
  const proofControl = useRef<
    | {
        control: SubmissionControl;
        method: SubmissionMethod;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (submission?.phase !== "ready") return;
    const tick = () => setSubmissionTime(Date.now() / 1000);
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [submission?.phase]);
  /** A running deposit's stages; a failed one stays until its error is dismissed. */
  const [depositTracker, setDepositTracker] = useState<DepositTracker>();
  /** A private action's steps after its confirmation; a failed one stays beside its error. */
  const actionProgress = useActionProgress();
  useRelayStatus(config, actionProgress);
  useEffect(() => {
    if (!error) {
      setDepositTracker((tracker) => (tracker?.failed ? undefined : tracker));
      if (readActionProgress()?.failed && !working.current)
        setActionProgress(undefined);
    }
  }, [error]);
  /** Runs a deposit with its stages shown; a failure marks the stage it stopped at. */
  async function trackDeposit<T>(
    start: DepositTracker,
    deposit: () => Promise<T>,
  ) {
    setDepositTracker(start);
    try {
      return await deposit();
    } catch (failure) {
      setDepositTracker((tracker) => tracker && { ...tracker, failed: true });
      throw failure;
    }
  }
  const reportProgress = useCallback<Progress>((message, proof, _, stage) => {
    setMessage(message);
    if (stage) {
      // A wallet deposit's own transaction moves its stages along.
      const deposit = walletDepositStage(stage);
      if (deposit)
        setDepositTracker((tracker) =>
          tracker?.kind === "wallet"
            ? advanceDeposit(tracker, deposit)
            : tracker,
        );
      // A private action's steps, and once it is past its proof, nothing is left to cancel.
      updateActionProgress((progress) => walletStage(progress, stage));
      const control = proofControl.current?.control;
      if (
        control &&
        !control.signal.aborted &&
        control.state.phase === "proving" &&
        actionSent(readActionProgress())
      )
        control.submitting();
    }
    if (!proof) return;
    const timing = { ...proof, observedAt: performance.now() };
    setProofs((previous) =>
      previous.some((entry) => entry.id === timing.id)
        ? previous.map((entry) => (entry.id === timing.id ? timing : entry))
        : [...previous, timing],
    );
  }, []);
  const [dismissedAccessError, setDismissedAccessError] = useState("");
  const [, render] = useState(0);
  const [source, setSource] = useState(positions[0].id),
    [destination, setDestination] = useState(
      positions[1]?.id ?? positions[0].id,
    );
  // Only remember an explicit pair. Other actions share source and destination.
  const [lastSwap, setLastSwap] = useState<{ sell: string; buy: string }>();
  // The funds forms share the amount and position fields with Swap. Remember
  // the ticket only in memory during a trip to Shield, never across accounts.
  const ticketInputs = useRef<SwapInputs>(null);
  const [fundingDraft, setFundingDraft] = useState<{
    sell: string;
    buy: string;
    amount: string;
    inputs: SwapInputs;
  }>();
  const [amount, setAmount] = useState(""),
    [orderType, setOrderType] = useState<TicketMode>("market"),
    [expiry, setExpiry] = useState(() =>
      orderExpiryFromMinutes(
        String(intentTimeoutMinutes() || DEFAULT_INTENT_TIMEOUT_MINUTES),
      ),
    ),
    [recipient, setRecipient] = useState("");
  const [receivedFile, setReceivedFile] = useState<File>();
  /** Send to an address or as a link; to an address, refundable or direct. */
  const [sendMode, setSendMode] = useState<SendMode>(() =>
    page === "notes" &&
    new URLSearchParams(location.search).get("send") === "link"
      ? "link"
      : "address",
  );
  const [sendKind, setSendKind] = useState<SendKind>(DEFAULT_SEND_KIND);
  const [linkExpiryChoice, setLinkExpiryChoice] = useState(() =>
    orderExpiryFromMinutes(String(LINK_DEFAULT_MINUTES)),
  );
  /** A payment link opened in this tab, waiting to be claimed. */
  const [claim, setClaim] = useState<{
    link: LinkedPayment;
    amount?: string;
    error?: string;
  }>();
  const [assetTransferAmount, setAssetTransferAmount] = useState(false);
  // MAX spends the free shares of this position. Editing the amount drops MAX.
  const [withdrawAll, setWithdrawAll] = useState<string>();
  /**
   * A send opened with its asset and amount set (a payment request, a landing link): the panel
   * picks the position that covers the amount, also once the balances arrive, until one is picked
   * by hand.
   */
  const [sendAuto, setSendAuto] = useState(false);
  const [actionDialog, setActionDialog] = useState<
    FundsAction | "receive" | "address" | "request" | "aave-yield"
  >();
  /**
   * The review under way began in the overview's Positions and notes section (a conversion, or a
   * combine there): it shows in that section's panel, in the conversion ticket's place.
   */
  const [reviewInPanel, setReviewInPanel] = useState(false);
  const [convertAll, setConvertAll] = useState(false);
  const [operation, setOperation] = useState<Operation>(
    page === "notes" ? "send" : "deposit",
  );
  const [review, setReviewState] = useState<
    ActionReviewDetails & {
      execute?: () => Promise<unknown>;
      submissionMethod?: SubmissionMethod;
      action?:
        | "collection"
        | "link"
        | "direct"
        | "move"
        | "claim"
        | "reclaim"
        | "refresh"
        | "sendNow";
      /** The amount the activity records when it isn't the one entered: a conversion's assets,
       * or what a Max payment's recipient receives. */
      convertedAssets?: bigint;
      /** The action proves on this device, so its proof is approved before it is sent. */
      proof?: boolean;
      /** Receipt title, amount label and description, when the action has its own. */
      result?: [string, string, string];
      /** An order published to the order hub: no wallet transaction. */
      publish?: boolean;
      /** This review can only ask for funding, never publish an order. */
      needsFunding?: boolean;
      /** A market order whose progress continues after publication. */
      marketSwap?: boolean;
      /** The exact address this review parsed for an address-bound payment. */
      paymentRecipient?: { address: string; name: string };
      /** A private-quote trade: a maker's quote, taken from the ticket. */
      rfq?: boolean;
      /** A first step: once it is in, this review opens instead of a receipt. */
      next?: () => Promise<unknown>;
      /**
       * A relayed spend the batch route may also take (`offerBatch`): its fee position, and how it
       * is sent on a batch relay.
       */
      batchable?: {
        position: string;
        newRoot?: boolean;
        /** Its immediate option, in English: "Claim now". */
        now?: string;
        payWithWallet?: () => Promise<unknown>;
        execute: (relay: PositionActionRelay) => Promise<unknown>;
      };
    }
  >();
  /**
   * The review being prepared (`prepareReview`). Once it is closed or replaced (the person closed
   * it, or edited what it was for), what its preparation sets or throws is dropped.
   */
  const preparation = useRef<{ cancel: AbortController; label: string }>(
    undefined,
  );
  function setReview(next: typeof review) {
    const preparing = preparation.current;
    if (preparing && !next) preparing.cancel.abort();
    else if (preparing?.cancel.signal.aborted) return;
    setReviewState(next);
  }
  /** The review under preparation now waits for `label` (its confirm button says so). */
  function preparingFor(label?: string) {
    const preparing = preparation.current;
    if (!preparing || preparing.cancel.signal.aborted) return;
    const shown = label ?? preparing.label;
    setReviewState((current) =>
      current?.pending && current.pending !== shown
        ? { ...current, pending: shown }
        : current,
    );
  }
  /** Prepares the last review again, after preparing it stopped (its Try again). */
  const preparedLast = useRef<() => void>(undefined);
  /** The review on screen, for work that finishes after the render that started it. */
  const shownReview = useRef<typeof review>(undefined);
  /** An order proved while its review is read (`optimistic-proof.ts`): its review's alone. */
  const optimistic = useRef(new OptimisticProofs());
  useEffect(() => {
    shownReview.current = review;
    optimistic.current.keepOnly(review);
  }, [review]);
  useEffect(() => {
    // Hidden, the page proves nothing it wasn't asked to; leaving it drops what it started.
    const hidden = () => {
      if (document.hidden) optimistic.current.discard();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      optimistic.current.discard();
    };
  }, []);
  /** The Private quotes tab asks makers, on "Get best quote", for the amount on the ticket. */
  const darkPoolSale = ((): DarkPoolSale | undefined => {
    if (page !== "swap" || orderType !== "rfq") return undefined;
    const sell = positions.find((p) => p.id === source);
    const buy = positions.find((p) => p.id === destination);
    if (!sell || !buy || sell.underlying === buy.underlying) return undefined;
    let assets = 0n;
    try {
      assets = parseUnits(amount || "0", sell.decimals);
    } catch {
      return undefined;
    }
    if (assets <= 0n) return undefined;
    // Makers often quote only one of a token's positions: both are tried.
    const other = positions.find(
      (p) => p.symbol === buy.symbol && p.id !== buy.id,
    );
    return {
      sellPosition: sell.id,
      buyPositions: [buy.id, ...(other ? [other.id] : [])],
      assets,
    };
  })();
  /** Makers' private quotes: the Swap page's Private quotes tab. */
  const rfq = useRfqRoute({
    config,
    wallet,
    session,
    enabled: page === "swap" && orderType === "rfq",
    sale: darkPoolSale,
  });
  const [, setContactRevision] = useState(0);
  const [completed, setCompleted] = useState<{
    title: string;
    amountLabel: string;
    amount: string;
    description: string;
    explorer?: string;
    paymentLink?: string;
    paymentFile?: PaymentFileDownload;
    notice?: string;
    /** Good news to add, not a warning: a batched payment's link works once it settles. */
    note?: string;
    autoCloseMs?: number;
    /** A market swap's intent: the panel follows it, step by step, instead of a receipt. */
    swap?: string;
  }>();
  const [activityFilter, setActivityFilter] = useState<
    "all" | PoolEvent["kind"]
  >("all");
  const [vaultsOpen, setVaultsOpen] = useState(false);
  /** Unset until chosen: your own activity with an account open, the pool's without. */
  const [activityScope, setActivityScope] = useState<
    "mine" | "pool" | undefined
  >(() => (page === "activity" ? "pool" : undefined));
  /** Pool activity rows shown: the latest, then more on request. */
  const [poolShown, setPoolShown] = useState(POOL_ACTIVITY_LIMIT);
  const [poolFilter, setPoolFilter] = useState<"all" | PoolEvent["kind"]>(
    "all",
  );
  /** The Activity row whose detail is expanded. */
  const [activityOpen, setActivityOpen] = useState<string>();
  useEffect(() => {
    if (page !== "activity") setActivityOpen(undefined);
  }, [page]);
  /** Each pool event's keys, to tell this account's own on the Activity page. */
  const poolKeys = useMemo(
    () => poolHistory.keys ?? new Map<string, PoolEventKeys>(),
    [poolHistory.keys],
  );
  const scope = activityScope ?? (access.session ? "mine" : "pool");
  const poolMatches = useMemo(
    () =>
      page === "activity" && scope === "pool"
        ? poolHistory.all.filter(
            (event) => poolFilter === "all" || event.kind === poolFilter,
          )
        : [],
    [page, scope, poolHistory.all, poolFilter],
  );
  const visiblePool = useMemo(
    () => poolMatches.slice(0, poolShown),
    [poolMatches, poolShown],
  );
  const publicActions = usePublicActions(config, visiblePool, poolKeys);
  /** Where the open review was started. One from the swap page waits there. */
  const [panelPage, setPanelPage] = useState<Page>();
  /** The Shield card chose the amount already: review once it has rendered. */
  const [autoReview, setAutoReview] = useState(false);
  /** Withdrawing WETH to the connected wallet: unwrap it to ETH afterwards. */
  // With the unwrap application, WETH withdrawals arrive as ETH unless the user turns it off.
  const [unwrapWeth, setUnwrapWeth] = useState(() =>
    Boolean(config.walletDeployment?.eth),
  );
  /** WETH deposits pay with ETH through SealEth, when the deployment has it. */
  const [payWithEth, setPayWithEth] = useState(true);
  /** The running step of a split-then-order confirmation. */
  const [orderStep, setOrderStep] = useState<number>();
  const [balances, setBalances] = useState<
    Record<string, { shares: bigint; assets: bigint; shareDecimals: number }>
  >({});
  /**
   * Per position, what the account's actions in flight spend (`SealAccountWallet.inFlightFunds`),
   * in its token's units, as the last sync read them: their input notes (`assets`), none of it
   * free now, and their `change`, which the Overview counts in its balance; what goes beyond the
   * change shows there as pending. `balances` holds none of it: its notes are those an action can
   * spend now or an open order holds.
   */
  const [inFlightFunds, setInFlightFunds] = useState<
    Record<string, InFlightHold>
  >({});
  /** `balances` holds the open account's figures: as saved, or synced. Until then they show as
   * loading, never as zero. */
  const [balancesKnown, setBalancesKnown] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [accountSyncedAt, setAccountSyncedAt] = useState(0);
  /** The pool's notes as the last sync counted them, saved with the account's rates. */
  const [savedNotes, setSavedNotes] = useState<PoolNotes>();
  /** The privacy card's figures: as saved, until this sync has read every log. A count taken
   * while the logs still arrive, range by range, would start low and climb. */
  // A sync that continued from a snapshot read no older log: the saved count stands meanwhile.
  const notes = accountSyncedAt ? (syncedNotes ?? savedNotes) : savedNotes;
  /** When the open wallet's last sync finished, read where a render's state would be stale. */
  const lastSync = useRef<{
    wallet?: PositionWallet;
    view?: PositionWallet["view"];
    at: number;
  }>({ at: 0 });
  /** The chain's clock now: the last sync's block time, moved on by the time since that sync. */
  const chainNow = (client: PositionWallet) =>
    client.chainTime +
    BigInt(
      lastSync.current.wallet === client
        ? Math.floor(Math.max(0, Date.now() - lastSync.current.at) / 1000)
        : 0,
    );
  // Another account: whatever its predecessor proved early is not this one's.
  useEffect(() => optimistic.current.discard(), [wallet]);
  const syncAttempt = useRef<Session | null>(null);
  /** A sync still running: the account's first after it opens, or the one after an action. The
   * balance shows meanwhile and forms stay usable; an action waits for it, so nothing is reviewed
   * against stale notes. */
  const pendingSync = useRef<Promise<unknown> | undefined>(undefined);
  /** A Refresh click in progress: its icon spins in place; no panel opens. */
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const read = () => {
      try {
        const request = readPaymentRequest(location.hash, config);
        const address = request?.recipient ?? readAddressLink(location.hash);
        if (!address || working.current) return;
        const deployment = new URLSearchParams(location.search).get(
          "deployment",
        );
        // Addresses work on every network; only a payment request names one
        // (it asks for a token on that deployment).
        if (request && deployment && deployment !== config.deploymentId)
          throw new Error(
            "This payment request belongs to a different SEAL deployment.",
          );
        setAssetTransferAmount(!!request);
        // Idle to start; the position that covers the amount once the balances show (`sendAuto`).
        setSendAuto(!!request);
        if (request) {
          const position =
            positions.find(
              (candidate) =>
                candidate.symbol === request.token && candidate.mode === "idle",
            ) ??
            positions.find((candidate) => candidate.symbol === request.token);
          if (!position)
            throw new Error("This asset is unavailable for private transfers.");
          setSource(position.id);
        }
        setAmount(request?.amount ?? "");
        setReview(undefined);
        setPage("notes");
        setOperation("send");
        setRecipient(address);
        setActionDialog("send");
        history.replaceState(
          history.state,
          "",
          location.pathname + location.search,
        );
      } catch (failure) {
        setError(errorText(failure));
      }
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [config, positions]);
  /** A payment link a sender sent (`#payment=`), kept in this tab until it is imported. */
  const [linkedPayment, setLinkedPayment] = useState<string>();
  /** The unlock was offered once for it: closing the panel isn't undone. */
  const askedUnlockForPayment = useRef(false);
  /**
   * A `#claim=` or `#payment=` fragment, from the address bar or pasted in Open a transfer: a
   * link opens its claim; a payment waits in this tab until its account can import it. The code
   * lives only in this tab, never in the address bar or history. False if it was refused.
   */
  function openPaymentLink(hash: string) {
    const claiming = hash.startsWith("#claim=");
    try {
      // An earlier stack's link is refused with its own message (`seal-errors.ts`).
      const link = readPaymentLinkHash(hash);
      if (!link) return false;
      try {
        if (claiming) sessionStorage.setItem(CLAIM_KEY, hash.slice(7));
        else sessionStorage.setItem(PAYMENT_LINK_KEY, hash);
      } catch {
        /* Without storage the link must be opened again after a reload. */
      }
      if (claiming) {
        setClaim({ link });
        setPage("notes");
      } else setLinkedPayment(hash);
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    }
  }
  useEffect(() => {
    const read = () => {
      const hash = location.hash;
      if (hash.startsWith("#claim=") || hash.startsWith("#payment=")) {
        // Off the address bar and history at once; the link stays in the chat it came from.
        history.replaceState(
          history.state,
          "",
          location.pathname + location.search,
        );
        openPaymentLink(hash);
        return;
      }
      let claimCode: string | null = null;
      let payment: string | null = null;
      try {
        claimCode = sessionStorage.getItem(CLAIM_KEY);
        payment = sessionStorage.getItem(PAYMENT_LINK_KEY);
      } catch {
        /* Nothing was kept. */
      }
      if (claimCode) openPaymentLink(`#claim=${claimCode}`);
      if (payment) setLinkedPayment(payment);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  // What the link holds, valued at the pool's rate; no account needed.
  useEffect(() => {
    if (!claim || claim.amount || claim.error) return;
    const { link } = claim;
    const { file } = link;
    const position = positions.find(
      (p) => BigInt(p.id) === BigInt(file.position),
    );
    const update = (change: { amount?: string; error?: string }) =>
      setClaim((current) =>
        current?.link === link ? { ...current, ...change } : current,
      );
    if (
      file.chainId !== config.chainId ||
      file.pool.toLowerCase() !== config.pool.toLowerCase() ||
      !position
    ) {
      update({
        error: en(
          "This link pays on another SEAL network. Switch networks, then open it again.",
        ),
      });
      return;
    }
    const value = BigInt(file.shares);
    const shares = en`${formatSwapAmount(value, shareDecimalsOf(position), `${position.symbol} shares`, "nearest")} ${position.symbol} shares`;
    void (
      // From public totals: the node never sees the link's amount.
      previewRedeem(
        { provider: accountRpc(config), pool: config.pool },
        position.id,
        value,
      )
        .then((assets) =>
          update({
            amount: `${formatSwapAmount(assets, position.decimals, position.symbol, "nearest")} ${position.symbol}`,
          }),
        )
        .catch(() => update({ amount: shares }))
    );
  }, [claim, config, positions]);
  const mount = useRef(true);
  const started = useRef(false);
  useEffect(() => {
    mount.current = true;
    return () => {
      mount.current = false;
    };
  }, []);
  async function refresh(
    client = wallet,
    owner = session,
    signal?: AbortSignal,
  ) {
    if (!client) return;
    const read = async () => {
      await client.sync();
      await showBalances(client, owner, client.view);
    };
    if (config.local) await read();
    else
      await syncBalances(read, {
        current: () =>
          mount.current &&
          !owner?.locked &&
          !signal?.aborted &&
          (!owner || syncAttempt.current === owner),
        catchingUp: () => setMessage(en("Syncing private balances…")),
        internet: internetAvailable,
        fallbacks: !!config.rpcFallbacks?.length,
      });
    if (owner && !owner.locked && syncAttempt.current === owner)
      clearSyncError();
  }
  /** The balances `client` holds after its sync. The totals they were valued at are kept for the
   * next unlock's saved balance. */
  async function showBalances(
    client: PositionWallet,
    owner: Session | undefined,
    // Revaluing a balance after a local action cannot postpone the next chain sync.
    syncedView?: PositionWallet["view"],
  ) {
    // A second sync here could open a delayed payment after we read the notes.
    const intents = client.options.intents ? client.currentIntents() : [];
    const totals: Record<string, VaultTotals> = {};
    const flights: Record<string, InFlightHold> = {};
    const entries = await Promise.all(
      positions.map(async (p) => {
        const shares = client.spendable
          .filter((n) => n.note.asset === BigInt(p.id))
          .reduce((sum, n) => sum + n.note.value, 0n);
        const flying = client.inFlightFunds.filter(
          (f) => BigInt(f.position) === BigInt(p.id),
        );
        const spends = flying.reduce((sum, f) => sum + f.spends, 0n);
        const change = flying.reduce((sum, f) => sum + f.change, 0n);
        if (shares || spends)
          totals[p.id.toLowerCase()] = await vaultTotals(client, p.id);
        const assets = (value: bigint) =>
          value ? poolPreviewRedeem(totals[p.id.toLowerCase()], value) : 0n;
        if (spends)
          flights[p.id] = {
            assets: assets(spends),
            change: assets(change),
            actions: flying.map((f) => ({
              id: f.id,
              batch: f.batch,
              assets: assets(f.spends),
            })),
          };
        return [
          p.id,
          {
            shares,
            assets: assets(shares),
            shareDecimals: shareDecimalsOf(p),
            change,
          },
        ] as const;
      }),
    );
    if (mount.current && !owner?.locked) {
      setBalances(
        Object.fromEntries(
          entries.map(([id, { shares, assets, shareDecimals }]) => [
            id,
            { shares, assets, shareDecimals },
          ]),
        ),
      );
      setInFlightFunds(flights);
      setBalancesKnown(true);
      if (owner)
        void saveRates(owner, {
          totals,
          decimals: Object.fromEntries(
            entries.map(([id, { shareDecimals }]) => [
              id.toLowerCase(),
              shareDecimals,
            ]),
          ),
          // Shown on the next unlock before its sync, so the balance never looks gone: with the
          // change of actions in flight, as the Overview counts it.
          shares: Object.fromEntries(
            entries
              .filter(([, { shares, change }]) => shares + change)
              .map(([id, { shares, change }]) => [
                id.toLowerCase(),
                shares + change,
              ]),
          ),
          // The sync has read every log: the next page load's privacy card starts from these.
          notes:
            poolNotes(
              client.view?.logs ?? [],
              lastDepositOf(owner.vault.activity)?.txHash || undefined,
            ) ?? savedNotes,
        }).catch(() => {});
      setIntentRows(intents);
      setAccountSyncedAt(Date.now());
      lastSync.current = { wallet: client, view: syncedView, at: Date.now() };
      render((n) => n + 1);
      // In the background: orders a reload cut off, and a restored device's open orders.
      if (owner) void resumeOpenOrders(client).catch(() => {});
    }
  }
  useEffect(() => {
    // Access is unlocked before the wallet exists. A failed open still needs a retry.
    const owner = access.session;
    if (!owner) return;
    let stopped = false;
    let checking = false;
    let forceSync = false;
    const idle = () =>
      !stopped &&
      document.visibilityState === "visible" &&
      !working.current &&
      !pendingSync.current &&
      !owner.locked;
    const background = async () => {
      if (!idle() || checking) return;
      checking = true;
      try {
        // The account's first sync never got as far as its wallet: start it again.
        if (!wallet) return await latestRetry.current();
        const last = lastSync.current;
        const skip =
          !forceSync &&
          last.wallet === wallet &&
          last.view === wallet.view &&
          (await canSkipAccountSync(wallet, last.at, poolTip.current));
        // A return to the tab while the counter was loading also forces a sync.
        if ((!skip || forceSync) && idle() && lastSync.current === last) {
          forceSync = false;
          await refresh(wallet, owner).catch((failure) => {
            if (
              idle() &&
              (failure instanceof OfflineError ||
                failure instanceof RpcsUnavailableError)
            )
              showSyncError(failure);
          });
        }
      } finally {
        checking = false;
      }
    };
    const timer = setInterval(background, BACKGROUND_SYNC_MS);
    // Back to the tab: what arrived while it was hidden shows at once.
    const shown = () => {
      if (document.visibilityState === "visible") {
        forceSync = true;
        void background();
      }
    };
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("online", shown);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("online", shown);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [wallet, access.session]);
  // Opening Activity syncs at once, unless a sync just ran.
  useEffect(() => {
    if (page !== "activity" || !wallet || !session || session.locked) return;
    if (working.current || pendingSync.current) return;
    if (Date.now() - (lastSync.current?.at ?? 0) < 5_000) return;
    void refresh(wallet, session).catch(() => {});
  }, [page, wallet, session]);
  /** Buttons and pull-to-refresh keep saved figures visible until the next sync finishes. */
  async function refreshQuietly() {
    if (refreshing || working.current) return;
    setRefreshing(true);
    await (pendingSync.current ?? refresh())
      .catch((failure) => {
        if (
          mount.current &&
          session &&
          !session.locked &&
          syncAttempt.current === session
        )
          showSyncError(failure, true);
      })
      .finally(() => {
        if (mount.current) setRefreshing(false);
      });
  }
  async function run(
    action?: () => Promise<unknown>,
    sync = true,
    title = en("Processing request"),
    /** False for actions that read no notes (connecting a wallet): they don't wait for a sync. */
    {
      needsNotes = true,
      navigable = false,
      quietWalletRejection = false,
    }: {
      needsNotes?: boolean;
      /** True for a job that moves nothing (opening or syncing the account): navigation isn't held. */
      navigable?: boolean;
      quietWalletRejection?: boolean;
    } = {},
  ) {
    if (working.current) {
      if (movingRef.current)
        setError(
          en(
            "Money is moving from another address to your main balance. Try again in a few seconds.",
          ),
        );
      return;
    }
    working.current = true;
    // An action the person waits on holds off the auto-lock until it ends, in every tab. Opening
    // or syncing the account moves nothing: the delay runs as usual.
    const workDone = navigable ? undefined : startWork();
    setProgressTitle(title);
    setBusy(true);
    setBusyNavigable(navigable);
    busyNavigableRef.current = navigable;
    setError("");
    setMessage("");
    setProofs([]);
    try {
      // A received payment being collected on its own finishes first: one proof at a time.
      if (autoCollect.busy) {
        setMessage(en("Finishing collecting a received payment…"));
        await autoCollect.idle();
        setMessage("");
      }
      // An action reviewed while the account syncs waits for it: it must see every note.
      const pending = needsNotes ? pendingSync.current : undefined;
      if (pending) {
        setMessage(en("Finishing your account sync…"));
        await pending.catch(() => {});
        setMessage("");
      }
      await action?.();
      if (sync && action) {
        // The result shows at once: its transaction is final. Balances catch up a moment later in
        // the background, and an action started meanwhile waits for them.
        const task = refresh();
        pendingSync.current = task;
        void task
          .catch(() => {})
          .finally(() => {
            if (pendingSync.current === task) pendingSync.current = undefined;
          });
      } else if (sync) {
        await refresh();
      }
    } catch (failure) {
      if (mount.current && !proofControl.current?.control.signal.aborted) {
        const reason = errorText(failure);
        if (
          quietWalletRejection &&
          (isWalletNotice(reason) || failure instanceof PaymentCancelledError)
        )
          return;
        setError(reason);
      }
    } finally {
      working.current = false;
      busyNavigableRef.current = false;
      workDone?.();
      const waitingReview = reviewAfterJob.current;
      reviewAfterJob.current = undefined;
      if (waitingReview) window.setTimeout(waitingReview, 0);
      if (mount.current) {
        setMessage("");
        setProofs([]);
        setBusy(false);
        setBusyNavigable(false);
      }
    }
  }
  /**
   * Connects the browser wallet at once, even while the account syncs. The wallet's own prompt is
   * the progress: the header's pill says "Connecting…" and nothing on the page moves. With more
   * than one wallet in the browser (Brave Wallet beside MetaMask, say) and none chosen here
   * before, the pill first asks which one.
   */
  /** Return to the filled ticket. Connecting is never consent to place the order. */
  function openOrderWallet() {
    setReview(undefined);
    connectWallet();
  }
  function connectWallet(chosen?: InjectedWallet) {
    if (walletConnecting) return;
    // The app has no extensions: its own wallets are chosen, made or imported in their panel.
    if (appShell && !chosen) {
      setAppWalletPanel(true);
      return;
    }
    const wallet =
      chosen ??
      selectedInjectedWallet(
        connection?.providerId ?? initialWallet?.providerId,
      );
    if (!wallet && discoverWallets().length > 1) {
      setChoosingWallet(true);
      return;
    }
    setChoosingWallet(false);
    setWalletConnecting(true);
    setError("");
    const selection = ++walletSelection.current;
    void connectInjected(config, wallet, undefined, true)
      .then((connected) => {
        if (!mount.current || walletSelection.current !== selection) return;
        setConnection(connected);
        rememberWallet(connected, "injected", config);
      })
      .catch((failure) => {
        if (mount.current && walletSelection.current === selection)
          setError(errorText(failure));
      })
      .finally(() => {
        if (mount.current && walletSelection.current === selection)
          setWalletConnecting(false);
      });
  }
  function selectFundedLocalWallet() {
    if (!isLocalConfig(config) || working.current) return;
    const selection = ++walletSelection.current;
    setWalletConnecting(false);
    setChoosingWallet(false);
    void run(
      async () => {
        const local = {
          ...(await connectLocal(config, 1)),
          name: en("Local test wallet"),
        };
        if (!mount.current || walletSelection.current !== selection) return;
        rememberWallet(local, "local-funding", config);
        setConnection(local);
      },
      false,
      en("Connecting local test wallet"),
      { needsNotes: false },
    );
  }
  async function open(index: number) {
    setMessage(en("Opening the encrypted account on this device…"));
    const connected = await connectLocal(config, index);
    if (!mount.current) return;
    setConnection(connected);
    rememberWallet(connected, index, config);
    if (
      access.session?.address.toLowerCase() === connected.address.toLowerCase()
    )
      return;
    access.suspend();
    const next = await unlockWallet(connected, config);
    if (!mount.current) {
      next.releaseLock?.();
      return;
    }
    access.setSession(next);
  }
  /**
   * A restore merged into the open account: its main wallet is built again from the merged vault and
   * synced. Work that holds the account now (an automatic move to the main balance, say) finishes
   * first; nothing else may keep the wallet from before the merge on screen. Its saves merge
   * meanwhile (wallet-storage.ts), so waiting loses nothing; after ten minutes of work the next
   * unlock or reload rebuilds it.
   */
  function rebuildMerged(next: Session, waited = 0) {
    if (!mount.current || next.locked || access.session !== next) return;
    if (working.current) {
      if (waited < 600)
        window.setTimeout(() => latestRebuild.current(next, waited + 1), 1_000);
      return;
    }
    syncAttempt.current = null;
    void run(() => syncAccount(next), false, undefined, { navigable: true });
  }
  const latestRebuild = useRef(rebuildMerged);
  latestRebuild.current = rebuildMerged;
  /**
   * The account as its last sync on this device left it: the shares, totals and pool note count
   * saved encrypted with its key. Nothing is asked of the node, so it shows at once.
   */
  async function showSavedBalances(owner: Session) {
    const rates = await readRates(owner);
    const saved = savedBalances(positions, rates, shareDecimalsOf);
    if (!saved || !mount.current || owner.locked) return;
    setBalances(saved);
    setInFlightFunds({});
    setBalancesKnown(true);
    setSavedNotes(rates?.notes);
  }
  async function syncAccount(next: Session) {
    setMessage(en("Syncing private balances…"));
    setReview(undefined);
    // The saved account shows at once, so its balance never looks gone; the sync then brings it
    // up to date.
    await showSavedBalances(next).catch(() => {});
    const client = await createSealAccount(
      config,
      next,
      reportProgress,
      () => proofControl.current?.control.signal,
      deployments,
    );
    if (mount.current && !next.locked)
      setActiveAccount({ session: next, wallet: client });
    await refresh(client, next);
    if (!mount.current || next.locked) return;
    setActiveAccount({ session: next, wallet: client });
  }
  function startBalanceSync(next: Session) {
    syncAttempt.current = next;
    setSyncing(true);
    const task = syncAccount(next);
    pendingSync.current = task;
    return task
      .catch((failure) => {
        if (mount.current && !next.locked && syncAttempt.current === next)
          showSyncError(failure);
      })
      .finally(() => {
        if (pendingSync.current === task) pendingSync.current = undefined;
        if (mount.current && syncAttempt.current === next) setSyncing(false);
      });
  }
  async function retryBalanceSync() {
    const next = access.session;
    if (!next || next.locked || working.current || pendingSync.current) return;
    clearSyncError();
    await startBalanceSync(next);
  }
  const latestRetry = useRef(retryBalanceSync);
  latestRetry.current = retryBalanceSync;
  // Paint the new session in its loading state immediately. Otherwise the
  // first frame after unlock says the balance is unavailable before a sync has begun.
  useLayoutEffect(() => {
    const next = access.session;
    if (syncAttempt.current !== next) clearSyncError();
    if (!next) {
      syncAttempt.current = null;
      if (iPhoneApp()) {
        setAccountPanel(undefined);
        setSignupStarted(false);
      }
      setActiveAccount(undefined);
      setCompleted(undefined);
      setReview(undefined);
      setLastSwap(undefined);
      setFundingDraft(undefined);
      setBalances({});
      setInFlightFunds({});
      setBalancesKnown(false);
      setSavedNotes(undefined);
      setAccountSyncedAt(0);
      setSyncing(false);
      setIntentRows([]);
      setUnsentOrders({});
      return;
    }
    if (syncAttempt.current === next) return;
    // Another account took this one's place in the tab: nothing of the last one stays on screen.
    if (syncAttempt.current && syncAttempt.current.address !== next.address) {
      setActionDialog(undefined);
      setCompleted(undefined);
      setReview(undefined);
      setLastSwap(undefined);
      setFundingDraft(undefined);
      setIntentRows([]);
      setUnsentOrders({});
    }
    setAccountSyncedAt(0);
    setBalances({});
    setInFlightFunds({});
    setBalancesKnown(false);
    setSavedNotes(undefined);
    startBalanceSync(next);
  }, [access.session]);
  useEffect(() => {
    const kind = initialWallet?.kind;
    if (typeof kind === "number") {
      if (!started.current && access.state !== "opening-local") {
        started.current = true;
        void run(() => open(kind), false, en("Opening account"), {
          navigable: true,
        });
      }
      return;
    }
  }, [initialWallet?.kind, access.state]);
  useEffect(() => {
    if (typeof initialWallet?.kind === "number") return;
    let cancelled = false;
    const selection = walletSelection.current;
    void (async () => {
      const remembered = initialWallet ?? (await restoreWallet(config));
      if (!remembered || cancelled) return;
      let connected: ConnectedWallet | undefined;
      if (typeof remembered.kind === "number") {
        connected = await connectLocal(config, remembered.kind).catch(
          () => undefined,
        );
      } else if (remembered.kind === "local-funding") {
        connected = await connectLocal(config, 1)
          .then((wallet) => ({ ...wallet, name: remembered.name }))
          .catch(() => undefined);
      } else {
        const provider = selectedInjectedWallet(remembered.providerId);
        if (provider)
          connected = await connectInjected(
            config,
            provider,
            remembered.address,
          ).catch(() => undefined);
      }
      if (connected && !cancelled && walletSelection.current === selection)
        setConnection((current) => current ?? connected);
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  /**
   * Open orders the order hub hasn't accepted, by lowercase id: sent again when the account
   * opened (`order-resume.ts`) and refused, or not reachable. Shown as "Not sent", with Send.
   */
  const [unsentOrders, setUnsentOrders] = useState<Record<string, string>>({});
  const [sendingOrder, setSendingOrder] = useState<string>();
  /** This wallet's resume: the hub's book read once, each unsent order sent again once. */
  const orderResume = useRef<{
    wallet?: PositionWallet;
    tried: Set<string>;
    adopted: boolean;
    running: boolean;
  }>({ tried: new Set(), adopted: false, running: false });
  /**
   * After a sync: takes back this account's open orders a device restored from the words doesn't
   * hold (from the hub's book, read in full), and sends again any order a reload cut off between
   * its proof and its publication. Quiet: a failure only marks the order "Not sent".
   */
  async function resumeOpenOrders(client: PositionWallet) {
    if (!client.options.intents || !config.relayerUrl || working.current)
      return;
    if (orderResume.current.wallet !== client)
      orderResume.current = {
        wallet: client,
        tried: new Set(),
        adopted: false,
        running: false,
      };
    const state = orderResume.current;
    if (state.running) return;
    state.running = true;
    try {
      let listed: Set<string> | undefined;
      let adopted: string[] = [];
      if (!state.adopted) {
        const book = await readSealBook(config).catch(() => undefined);
        if (book) {
          state.adopted = true;
          listed = new Set(book.map((entry) => entry.id.toLowerCase()));
          adopted = client.adoptIntents(book.map((entry) => entry.id));
        }
      }
      if (working.current) return;
      const { sent, refused } = await resumeOrders({
        rows: client.currentIntents(),
        listed,
        skip: state.tried,
        publish: (intent) => publishSealIntent(config, intent),
        published: async (id) => client.intentPublished(id),
      });
      for (const id of [...sent, ...refused.keys()])
        state.tried.add(id.toLowerCase());
      if (!mount.current || orderResume.current !== state) return;
      if (sent.length || refused.size)
        setUnsentOrders((current) => {
          const next = { ...current };
          for (const id of sent) delete next[id.toLowerCase()];
          for (const [id, failure] of refused)
            next[id.toLowerCase()] = errorText(failure);
          return next;
        });
      if (sent.length || adopted.length) {
        const rows = client.currentIntents();
        if (mount.current && orderResume.current === state) setIntentRows(rows);
      }
    } finally {
      state.running = false;
    }
  }
  /** Sends an order the hub hasn't accepted, by hand ("Send" on a "Not sent" order). */
  async function sendOrder(id: string) {
    const row = wallet?.state.intents?.find(
      (item) => item.id.toLowerCase() === id.toLowerCase(),
    );
    if (!wallet || !row?.intent) return;
    setSendingOrder(id);
    const workDone = startWork();
    try {
      await viaRelayer(() => publishSealIntent(config, row.intent!));
      wallet.intentPublished(id);
      if (!mount.current) return;
      setUnsentOrders((current) => {
        const next = { ...current };
        delete next[id.toLowerCase()];
        return next;
      });
      setIntentRows(await wallet.intents());
    } catch (failure) {
      if (!mount.current) return;
      setUnsentOrders((current) => ({
        ...current,
        [id.toLowerCase()]: errorText(failure),
      }));
      setError(errorText(failure));
    } finally {
      workDone();
      if (mount.current) setSendingOrder(undefined);
    }
  }
  async function signer(): Promise<Signer> {
    if (!connection)
      // A deposit always comes from a wallet; anything else the relayer could have sent.
      throw relayerDown && operation !== "deposit"
        ? new RelayerUnreachableError()
        : new Error("Connect a funding wallet.");
    await ensureWalletNetwork(connection, config);
    if (connection.connector === "injected") {
      const accounts = await (
        connection.signer.provider as BrowserProvider
      ).send("eth_accounts", []);
      if (
        !Array.isArray(accounts) ||
        accounts[0]?.toLowerCase() !== connection.address.toLowerCase()
      )
        throw new Error(
          "Your funding wallet changed. Reconnect it before confirming.",
        );
    }
    return connection.signer;
  }
  /** Payments that arrive by themselves: a chime, a notice and the bell (payment-arrivals.ts). */
  const paymentAlerts = usePaymentAlerts(session?.address, page === "overview");
  const owners = useSealOwners({
    session,
    wallet,
    positions,
    rates: balances,
    syncedAt: accountSyncedAt,
    onPaymentsReceived: paymentAlerts.announce,
  });
  /** From the bell: where the payments are now. A reclaimable one waits in Transfers. */
  function viewPayments(payments: readonly ArrivedPayment[]) {
    paymentAlerts.clear();
    navigate(
      payments.some((payment) => payment.refundable) ? "notes" : "activity",
    );
  }
  /** What each payment this account sent holds, from its own record of it. */
  const outgoingDetails = useMemo(
    () =>
      new Map(
        (wallet?.outgoing ?? []).map((payment) => [
          payment.commitment,
          {
            asset: payment.asset,
            value: payment.value,
            recipientKeyHash: payment.recipientPk
              ? BigInt(payment.recipientPk)
              : 0n,
          },
        ]),
      ),
    [wallet, accountSyncedAt],
  );
  /** Contacts and this account's own addresses, by name. */
  const contacts = (session?.vault.contacts ?? []).filter(
    (contact) => !contact.deletedAt && contact.chainId === config.chainId,
  );
  const known: KnownAddress[] = [
    ...contacts,
    ...owners.owners
      .filter((owner) => owner.address)
      .map((owner) => ({
        name: t("{name} (yours)", { name: owner.label }),
        address: owner.address,
      })),
  ];
  async function saveRecipientContact(address: string, name: string) {
    if (!session) throw new Error("Open your account to save a contact.");
    const previous = session.vault.contacts;
    const updated = upsertContact(previous, address, config.chainId, name);
    session.vault.contacts = updated;
    try {
      await saveVault(session);
      setContactRevision((revision) => revision + 1);
    } catch (error) {
      if (session.vault.contacts === updated) session.vault.contacts = previous;
      throw error;
    }
  }
  const selected = positions.find((p) => p.id === source)!;
  const wethDeposit =
    sponsoredDeposits && operation === "deposit" && selected.symbol === "WETH";
  const [wethApproval, setWethApproval] = useState<{
    connection: ConnectedWallet;
    token: string;
    allowance: bigint;
    permit: boolean;
  }>();
  useEffect(() => {
    const provider = connection?.signer.provider;
    const adapter = config.sealPool?.depositAdapter;
    if (!wethDeposit || !connection || !provider || !adapter || busy) return;
    let active = true;
    const refreshApproval = async () => {
      try {
        if ((await provider.getNetwork()).chainId !== BigInt(config.chainId))
          return;
        await assertWalletFork(config, provider);
        const token = new Contract(
          selected.underlying,
          ["function allowance(address,address) view returns(uint256)"],
          provider,
        );
        const [allowance, permit] = await Promise.all([
          token.allowance(connection.address, adapter) as Promise<bigint>,
          detectPermit(
            provider,
            config.chainId,
            selected.underlying,
            connection.address,
          ),
        ]);
        if (active)
          setWethApproval({
            connection,
            token: selected.underlying,
            allowance,
            permit: Boolean(permit),
          });
      } catch {
        if (active) setWethApproval(undefined);
      }
    };
    void refreshApproval();
    const changed = () => {
      setWethApproval(undefined);
      void refreshApproval();
    };
    window.addEventListener("focus", changed);
    connection.walletEvents?.on?.("chainChanged", changed);
    return () => {
      active = false;
      window.removeEventListener("focus", changed);
      connection.walletEvents?.removeListener?.("chainChanged", changed);
    };
  }, [busy, config, connection, selected.underlying, wethDeposit]);
  const checkedWeth =
    wethApproval?.connection === connection &&
    wethApproval?.token === selected.underlying
      ? wethApproval
      : undefined;
  let wethAmount = 0n;
  if (wethDeposit) {
    try {
      wethAmount = parseUnits(amount, selected.decimals);
    } catch {
      /* Incomplete input. */
    }
  }
  const canSponsorWeth = Boolean(
    checkedWeth?.permit ||
      (checkedWeth && checkedWeth.allowance >= (wethAmount || 1n)),
  );
  const assetSponsorship =
    sponsoredDeposits &&
    BigInt(selected.underlying) !== 0n &&
    (!wethDeposit || canSponsorWeth);
  const depositMethod =
    assetSponsorship && canRelayDeposit
      ? (fundsPreferences.deposit ??
        (selected.symbol === "USDC" ? "relayer" : "wallet"))
      : "wallet";
  const target = positions.find((p) => p.id === destination)!;
  const assetYieldConversion = actionDialog === "aave-yield";
  const startingYield = target.mode === "aave";
  const yieldTitle = yieldActionTitle(startingYield);
  /** A market order is an auction that starts at the quoted price, so it needs two tokens to quote. */
  const marketAvailable =
    intentsAvailable && selected.underlying !== target.underlying;
  const marketOrder = orderType === "market";
  const shareDecimals =
    balances[source]?.shareDecimals ?? shareDecimalsOf(selected);
  const reviewNetwork = networkName(config);
  /** A review's amount, as every amount shows (`token-amount.ts`), rounded `rounding`. */
  const reviewedAmount = (
    value: bigint,
    decimals: number,
    symbol: string,
    rounding: AmountRounding,
  ) => formatTokenAmount(value, decimals, symbol, rounding);
  /** Shares of the selected position as its token, at this account's rate. */
  const selectedShares = (shares: bigint, rounding: AmountRounding) =>
    positionSharesText(
      selected,
      shares,
      shareRateOf(selected, balances[source]),
      rounding,
    );
  const fromWallet = (address: string, name?: string) => (
    <span title={address}>
      {name ?? <Live text={() => t("Wallet")} />} · {address.slice(0, 6)}…
      {address.slice(-4)}
    </span>
  );
  // Show every character, including on touch screens where a hover title is unavailable.
  const withdrawalAddress = (address: string) => (
    <span className="review-withdrawal-address">{address}</span>
  );
  const reviewFields = (
    title: string,
    amountText: string,
    summaryTitle: string,
    confirmLabel?: string,
  ) => ({
    title,
    amount: amountText,
    symbol: selected.symbol as TokenSymbol,
    summaryTitle,
    confirmLabel,
    network: reviewNetwork,
  });
  useEffect(() => {
    // A deposit asked for before the account existed reviews once it is open.
    if (!autoReview || !amount || busy || !access.session) return;
    setAutoReview(false);
    prepareReview(() => reviewOperation(), false, operationDraft());
  }, [autoReview, amount, busy, access.session]);
  useEffect(() => {
    if (accountPanel || !depositAfterAccount.current) return;
    // The account flow closed: open the deposit it was for, or drop it if no account opened.
    const creating = depositAfterAccount.current === "create";
    depositAfterAccount.current = undefined;
    // Skipping recovery should land on the open wallet, not send the user
    // straight back to the recovery check on the deposit form.
    const proceeds = pendingProceeds.current;
    pendingProceeds.current = undefined;
    if (access.session && (!creating || !depositGate(access.session.vault))) {
      if (proceeds && connection?.address === proceeds.owner)
        depositProceeds(proceeds.token, proceeds.amount);
      else openAction("deposit");
    }
  }, [accountPanel, access.session]);
  /**
   * Opens a review at once and prepares it in place. `draft` is what the form already knows (its
   * title, amount, from and to); what is still read (the account's sync, a relay fee quote, RPC
   * reads) shows as placeholders in its rows, and its confirm button stays disabled, saying what it
   * waits for (`pending`), until `action` sets the review it prepared. Without a draft, the review
   * on screen is prepared again, "Updating…". Preparing that stops says why in the review, with a
   * retry. Closed meanwhile, the review stays closed: what its preparation sets or throws is dropped.
   */
  function prepareReview(
    action: () => Promise<unknown>,
    inPanel = false,
    draft?: NonNullable<typeof review>,
    /** It waited for a job already: it waits for whatever runs now, too. */
    waited = false,
  ) {
    if (working.current) {
      // Opening or syncing the account holds it, and a review must see every note: the review
      // opens now, says what it waits for, and is prepared when that ends. Closed meanwhile, it
      // stays closed. An action moving money still refuses a new review.
      if (!busyNavigableRef.current && !waited) return;
      const shown = draft ?? shownReview.current;
      if (!shown) return;
      setReviewInPanel(inPanel);
      setCompleted(undefined);
      rfq.setMakersOpen(false);
      setPanelPage(page);
      const waiting = {
        cancel: new AbortController(),
        label: draft?.pending ?? en("Updating…"),
      };
      preparation.current = waiting;
      setReviewState({
        ...shown,
        execute: undefined,
        pending: en("Syncing your account…"),
      });
      reviewAfterJob.current = () => {
        if (waiting.cancel.signal.aborted || preparation.current !== waiting)
          return;
        preparation.current = undefined;
        prepareReview(
          action,
          inPanel,
          { ...shown, pending: waiting.label },
          true,
        );
      };
      return;
    }
    const shown = draft ?? shownReview.current;
    if (!shown) return;
    const label = draft?.pending ?? en("Updating…");
    setReviewInPanel(inPanel);
    // A new review replaces the last action's receipt at once. Left showing, the receipt hid the
    // review, and its auto-close a few seconds later wiped the review with it.
    setCompleted(undefined);
    rfq.setMakersOpen(false);
    setPanelPage(page);
    const preparing = { cancel: new AbortController(), label };
    preparation.current = preparing;
    preparedLast.current = () => prepareReview(action, inPanel, shown);
    setReviewState({
      ...shown,
      // Nothing confirms a review before it is prepared.
      execute: undefined,
      // `run` first finishes a sync under way: every review must see every note.
      pending: pendingSync.current ? en("Syncing balances…") : label,
    });
    void run(
      async () => {
        preparingFor();
        try {
          await action();
        } catch (failure) {
          if (!preparing.cancel.signal.aborted) throw failure;
        }
        // Nothing was set (no account to review from): the placeholder doesn't stay.
        if (!preparing.cancel.signal.aborted)
          setReviewState((current) => (current?.pending ? undefined : current));
      },
      false,
      shown.title,
    ).finally(() => {
      if (preparation.current === preparing) preparation.current = undefined;
    });
  }
  /** `prepareReview` with its draft named first, for an action written out after it. */
  const reviewWith =
    (draft: NonNullable<typeof review> | undefined, inPanel = false) =>
    (action: () => Promise<unknown>) =>
      prepareReview(action, inPanel, draft);
  /** The parts of a review every draft has. */
  const draftFields = (
    title: string,
    amountText: string,
    summaryTitle: string,
    pending: string,
  ) => ({
    ...reviewFields(title, amountText, summaryTitle),
    details: [] as { label: string; value: ReactNode }[],
    terms: [] as ActionReviewDetails["terms"],
    note: "",
    pending,
  });
  /** A value still being read, in a review's row (`PendingValue`). */
  const pendingValue = <PendingValue />;
  /** The amount entered, in the selected token, as a review shows it; empty if it doesn't parse. */
  const enteredAmount = (
    decimals = selected.decimals,
    symbol = selected.symbol,
  ) => {
    try {
      return reviewAmount(
        parseUnits(amount, decimals),
        decimals,
        symbol,
        "nearest",
      ).text;
    } catch {
      return "";
    }
  };
  // Snapshot both values together when review opens. A market order shows its minimum here.
  const tradeValues = (to: PoolPosition, output: string) => ({
    sell: tradeValue(prices, selected.symbol, amount),
    buy: tradeValue(prices, to.symbol, output),
  });

  /**
   * What `reviewOperation`'s review shows before anything is read: the action, the amount entered,
   * where it goes from and to, and its terms, each value still to be read as a placeholder.
   */
  function operationDraft(minimum = ""): NonNullable<typeof review> {
    if (operation === "deposit") {
      const sponsored = depositMethod === "relayer";
      const ethDeposit = BigInt(selected.underlying) === 0n;
      return {
        ...draftFields(
          en("Review shielding"),
          enteredAmount(),
          en("Deposit terms"),
          sponsored ? en("Getting fee…") : en("Checking wallet…"),
        ),
        relayed: sponsored,
        details: [
          ...(connection
            ? [
                {
                  label: en("From"),
                  value: fromWallet(connection.address, connection.name),
                },
              ]
            : []),
          {
            label: en("To"),
            value:
              selected.mode === "aave"
                ? en("Private account · Aave")
                : en("Private account · Idle"),
          },
        ],
        terms: sponsored
          ? [
              { label: en("Intent service fee"), value: pendingValue },
              { label: en("You receive"), value: pendingValue, emphasis: true },
              {
                label: en("Network gas"),
                value: en("Paid by the intent service"),
              },
            ]
          : [
              {
                label: en("You receive"),
                value: enteredAmount(),
                emphasis: true,
              },
              {
                label: en("Token approval"),
                value: ethDeposit ? en("Not needed for ETH") : pendingValue,
              },
              {
                label: en("Network gas"),
                value: en("Estimated by your wallet"),
              },
            ],
      };
    }
    if (operation === "order") {
      const rfqTrade = orderType === "rfq";
      const floor = enteredAmount(target.decimals, target.symbol);
      const ticket = (
        title: string,
        summaryTitle: string,
        rows: ActionReviewDetails["terms"],
      ) => ({
        ...draftFields(title, enteredAmount(), summaryTitle, en("Checking…")),
        publish: true,
        rfq: rfqTrade,
        details: [
          { label: en("Sell from"), value: liveLabel(selected) },
          { label: en("Receive into"), value: liveLabel(target) },
        ],
        terms: rows,
      });
      if (rfqTrade)
        return ticket(en("Review trade"), en("Trade terms"), [
          { label: en("You receive"), value: pendingValue, emphasis: true },
          { label: en("Maker"), value: pendingValue },
        ]);
      const minimumText = (() => {
        try {
          return reviewAmount(
            parseUnits(minimum || "0", target.decimals),
            target.decimals,
            target.symbol,
            "down",
          ).text;
        } catch {
          return floor;
        }
      })();
      return {
        ...ticket(
          marketOrder ? en("Review swap") : en("Review limit order"),
          en("Order terms"),
          [
            { label: en("Fill"), value: en("Whole order, any solver") },
            { label: en("Expires"), value: pendingValue },
          ],
        ),
        marketSwap: marketOrder,
        tradeUsd: tradeValues(target, minimum),
        receive: {
          symbol: target.symbol as TokenSymbol,
          amount: minimumText,
          label: marketOrder ? en("Receive at least") : en("You receive"),
        },
      };
    }
    if (operation === "convert") {
      const relayed = conversionMethod === "relayer";
      return {
        ...draftFields(
          assetYieldConversion
            ? startingYield
              ? en("Review · Earn with Aave")
              : en("Review · Stop earning")
            : en("Review conversion"),
          assetYieldConversion
            ? convertAll
              ? ""
              : enteredAmount()
            : (() => {
                try {
                  return selectedShares(
                    parseUnits(amount, shareDecimals),
                    "nearest",
                  );
                } catch {
                  return "";
                }
              })(),
          en("Conversion terms"),
          relayed ? en("Getting fee…") : en("Checking…"),
        ),
        relayed,
        details: [
          { label: en("From"), value: liveLabel(selected) },
          { label: en("To"), value: liveLabel(target) },
        ],
        terms: [
          {
            label: assetYieldConversion
              ? relayed
                ? en("Expected after fees")
                : en("Minimum receive")
              : en("Minimum underlying"),
            value: pendingValue,
            emphasis: assetYieldConversion,
          },
          relayed
            ? { label: en("Relay fee"), value: pendingValue }
            : { label: en("Network gas"), value: en("Paid in ETH") },
        ],
      };
    }
    const relayed = fundsMethods[operation] === "relayer";
    const feeRow = relayed
      ? { label: en("Relay fee"), value: pendingValue }
      : { label: en("Network gas"), value: en("Paid in ETH") };
    const waitsFor = relayed ? en("Getting fee…") : en("Checking…");
    if (operation === "withdraw")
      return {
        ...draftFields(
          en("Review unshielding"),
          withdrawAll === source ? "" : enteredAmount(),
          en("Withdrawal terms"),
          waitsFor,
        ),
        relayed,
        details: [
          { label: en("From"), value: liveLabel(selected) },
          ...(recipient.trim()
            ? [{ label: en("To"), value: withdrawalAddress(recipient.trim()) }]
            : []),
        ],
        note: WITHDRAWAL_PUBLIC,
        terms: [
          {
            label:
              selected.mode === "aave"
                ? en("Estimated payout")
                : en("Wallet receives"),
            value: pendingValue,
            emphasis: true,
          },
          feeRow,
          { label: en("Total from balance"), value: pendingValue },
        ],
      };
    const sendAs = sendMethod(sendMode, sendKind, recipient);
    const sent = assetTransferAmount
      ? enteredAmount()
      : (() => {
          try {
            return selectedShares(parseUnits(amount, shareDecimals), "nearest");
          } catch {
            return "";
          }
        })();
    if (sendAs === "link")
      return {
        ...draftFields(
          en("Review payment link"),
          assetTransferAmount ? sent : "",
          en("Link terms"),
          waitsFor,
        ),
        relayed,
        details: [
          { label: en("From"), value: liveLabel(selected) },
          { label: en("To"), value: en("Whoever opens the link first") },
        ],
        terms: [
          { label: en("Link works until"), value: pendingValue },
          { label: en("Proof"), value: en("Generated on this device") },
          feeRow,
        ],
      };
    const direct = sendAs === "direct";
    const canonical = (() => {
      try {
        return canonicalContactAddress(recipient, config.chainId);
      } catch {
        return undefined;
      }
    })();
    return {
      ...draftFields(
        direct ? en("Review direct payment") : en("Review reclaimable payment"),
        sent,
        direct ? en("Payment terms") : en("Transfer terms"),
        waitsFor,
      ),
      relayed,
      // Its recipient name field shows from the start, and keeps what is typed in it.
      paymentRecipient: canonical
        ? {
            address: canonical,
            name:
              contacts.find((entry) => entry.address === canonical)?.name ?? "",
          }
        : undefined,
      details: [
        { label: en("From"), value: liveLabel(selected) },
        ...(canonical
          ? [
              {
                label: en("To"),
                value: (
                  <div className="review-payment-address">
                    <SealAddressChip
                      address={canonical}
                      name={addressName(recipient, known)}
                      size={22}
                    />
                  </div>
                ),
              },
            ]
          : []),
        {
          label: en("Arrives"),
          value: direct
            ? en("Direct · final, nothing to claim")
            : en("Reclaimable · they claim it"),
        },
      ],
      terms: [
        { label: en("They receive"), value: pendingValue, emphasis: true },
        feeRow,
        {
          label: en("Public"),
          value: en("Only that a private payment happened"),
        },
        { label: en("Proof"), value: en("Generated on this device") },
      ],
    };
  }
  async function reviewOperation(
    minimum = "",
    estimate?: string,
    solverGas?: string,
    belowMarket?: number,
  ) {
    if (!wallet) return;
    // Web deposits require a checked recovery backup.
    const gate =
      operation === "deposit" ? depositGate(session?.vault) : undefined;
    if (gate) {
      setAccountPanel("recovery-file");
      throw new Error(gate);
    }
    if (operation === "deposit" && connection)
      await checkDepositAddresses(connection.address);
    const depositSigner = async () => {
      const funding = await signer();
      await checkDepositAddresses(await funding.getAddress());
      return funding;
    };
    // The account syncs while the reads that don't need its notes run beside it; whatever reads
    // the notes waits for it, and a failed sync is still the error shown first. An order synced a
    // moment ago is reviewed from that sync at once, and syncs again beside its review
    // (`review-sync.ts`): the wallet syncs once more itself before it proves.
    const reviewSignal = preparation.current?.cancel.signal;
    const syncPlan = reviewSyncPlan({
      syncedAt:
        lastSync.current.wallet === wallet ? lastSync.current.at : undefined,
      now: Date.now(),
      order: operation === "order",
    });
    const synced =
      syncPlan === "before"
        ? refresh(wallet, session, reviewSignal)
        : Promise.resolve();
    synced.catch(() => {});
    if (syncPlan === "before") {
      // The review on screen says what it waits for: the sync, then what its draft named.
      preparingFor(en("Syncing balances…"));
      void synced.then(
        () => preparingFor(),
        () => {},
      );
    }
    /**
     * Once `shown` is on screen, the sync a review from the last sync skipped runs beside it. If
     * it changes what `read` reads from the notes, the review is prepared again (`again`), unless
     * it was closed or confirmed meanwhile: confirming waits for this sync, and checks the same.
     * `final` runs once the review's inputs are final: at once without that sync, else after it
     * left the notes as they were.
     */
    const followSync = (
      shown: object,
      read: () => string,
      again: () => Promise<unknown>,
      final?: () => void,
    ) => {
      if (syncPlan !== "beside") {
        final?.();
        return;
      }
      const before = read();
      const task = refresh();
      pendingSync.current = task;
      void task
        .then(() => {
          if (
            !mount.current ||
            working.current ||
            shownReview.current !== shown
          )
            return;
          if (read() !== before) prepareReview(again);
          else final?.();
        })
        .catch(() => {})
        .finally(() => {
          if (pendingSync.current === task) pendingSync.current = undefined;
        });
    };
    /** `read` started now, settled only after the sync, so the sync's error comes first. */
    const besideSync = <T,>(read: () => Promise<T>) => {
      const pending = (async () => read())();
      pending.catch(() => {});
      return Object.assign(
        async () => {
          await synced;
          return pending;
        },
        { pending },
      );
    };
    if (operation === "deposit") {
      if (!connection) throw new Error("Connect a funding wallet.");
      const assets = parseUnits(amount, selected.decimals);
      // The deposit to the nearest, its fee up, what it credits at least down.
      const depositAmount = (
        value: bigint,
        rounding: AmountRounding = "nearest",
      ) =>
        `${reviewedAmount(value, selected.decimals, selected.symbol, rounding)} ${selected.symbol}`;
      const sponsored =
        depositMethod === "relayer"
          ? await reviewSealSponsoredDeposit(
              config,
              wallet,
              await depositSigner(),
              selected,
              assets,
            ).catch((failure: unknown) => {
              if (!depositSponsorshipUnavailable(failure)) throw failure;
              setFundsPreferences((previous) => ({
                ...previous,
                deposit: "wallet",
              }));
              return undefined;
            })
          : undefined;
      if (sponsored) {
        await synced;
        setReview({
          ...reviewFields(
            en("Review shielding"),
            depositAmount(assets),
            en("Deposit terms"),
            en("Sign and shield"),
          ),
          relayed: true,
          highDepositFee: sponsored.highFee
            ? {
                maximum: `${formatUnits(sponsored.fee, selected.decimals)} ${selected.symbol}`,
              }
            : undefined,
          details: [
            {
              label: en("From"),
              value: fromWallet(connection.address, connection.name),
            },
            {
              label: en("To"),
              value:
                selected.mode === "aave"
                  ? en("Private account · Aave")
                  : en("Private account · Idle"),
            },
          ],
          terms: [
            {
              label: en("Intent service fee"),
              value:
                sponsored.expectedFee === sponsored.fee
                  ? en`Up to ${depositAmount(sponsored.fee, "up")}`
                  : en`About ${depositAmount(sponsored.expectedFee, "up")} · up to ${depositAmount(sponsored.fee, "up")} if gas rises`,
            },
            {
              label: en("You receive"),
              value: en`At least ${depositAmount(sponsored.credited, "down")}`,
              emphasis: true,
            },
            {
              label: en("Network gas"),
              value: en("Paid by the intent service"),
            },
          ],
          note: en(
            "The intent service pays gas and deducts its fee from the deposit.",
          ),
          execute: () =>
            trackDeposit({ kind: "sponsored", stage: "sign" }, async () =>
              executeSealSponsoredDeposit(
                config,
                wallet,
                await depositSigner(),
                sponsored,
                (message, stage) => {
                  setMessage(message);
                  setDepositTracker(
                    (tracker) => tracker && advanceDeposit(tracker, stage),
                  );
                },
              ),
            ),
        });
        return;
      }
      const provider = wallet.options.provider;
      // The funding wallet's allowance is read through that wallet's own provider: the app's
      // RPC, which also syncs the private account, never sees the public wallet. Without one,
      // the approval is checked on confirmation.
      const walletReader = connection.signer.provider;
      const token =
        walletReader &&
        BigInt(selected.underlying) !== 0n &&
        new Contract(
          selected.underlying,
          ["function allowance(address,address) view returns (uint256)"],
          walletReader,
        );
      // One wave after the block number: the share preview and the allowance.
      const reads = besideSync(async () => {
        const at = { blockTag: await provider.getBlockNumber() };
        const allowance = token
          ? (
              token.allowance(
                connection.address,
                config.pool,
              ) as Promise<bigint>
            ).catch(() => undefined)
          : undefined;
        const shares = previewDeposit(wallet, source, assets, at);
        shares.catch(() => {});
        return { shares, allowance };
      });
      const pending = await reads();
      const [shares, allowance]: [bigint, bigint | undefined] =
        await Promise.all([pending.shares, pending.allowance]);
      // ETH is sent with the deposit itself: no approval.
      const ethDeposit = BigInt(selected.underlying) === 0n;
      const minShares = (shares * 995n) / 1000n;
      if (minShares <= 0n) throw new Error("Enter a larger deposit amount.");
      setReview({
        ...reviewFields(
          en("Review shielding"),
          depositAmount(assets),
          en("Deposit terms"),
          en("Confirm shielding"),
        ),
        details: [
          {
            label: en("From"),
            value: fromWallet(connection.address, connection.name),
          },
          {
            label: en("To"),
            value:
              selected.mode === "aave"
                ? en("Private account · Aave")
                : en("Private account · Idle"),
          },
        ],
        note:
          selected.mode === "aave"
            ? en("Your deposit is supplied to Aave to earn variable yield.")
            : en("Your deposit stays idle in your private account."),
        terms: [
          {
            label: en("You receive"),
            value: depositAmount(assets),
            emphasis: true,
          },
          ethDeposit
            ? { label: en("Token approval"), value: en("Not needed for ETH") }
            : {
                label: en("Token approval"),
                value:
                  allowance === undefined
                    ? en("Checked on confirmation")
                    : allowance < assets
                      ? en("Required")
                      : en("Already approved"),
              },
          { label: en("Network gas"), value: en("Estimated by your wallet") },
        ],
        execute: () => {
          // ETH needs no approval; an unknown allowance may.
          const approval =
            !ethDeposit && (allowance === undefined || allowance < assets);
          return trackDeposit(
            {
              kind: "wallet",
              stage: approval ? "approve" : "deposit",
              approval,
            },
            async () =>
              wallet.deposit(await depositSigner(), source, assets, minShares),
          );
        },
      });
    } else {
      const requestedTransfer = operation === "send" && assetTransferAmount;
      const payoutBeside =
        operation === "withdraw"
          ? besideSync(() => readPayoutPreview(wallet.sdk.options, source))
          : undefined;
      const useFullBalance = assetYieldConversion && convertAll;
      // Beside the sync: the amount in shares (from public totals) and an order's protocol fee.
      const sharesBeside = useFullBalance
        ? undefined
        : requestedTransfer || assetYieldConversion
          ? besideSync(() =>
              previewWithdraw(
                wallet,
                source,
                parseUnits(amount, selected.decimals),
              ),
            )
          : operation === "order"
            ? besideSync(() =>
                previewDeposit(
                  wallet,
                  source,
                  parseUnits(amount, selected.decimals),
                ),
              )
            : undefined;
      // The protocol fee is the intent adapter's, read now: never assumed.
      const feeBpsBeside =
        operation === "order" && orderType !== "rfq" && relayAvailable
          ? besideSync(async () =>
              Number(
                await new Contract(
                  intentAdapter!,
                  ["function feeBps() view returns(uint256)"],
                  wallet.options.provider,
                ).feeBps(),
              ),
            )
          : undefined;
      // A relayed withdrawal, payment or conversion is quoted beside the sync too, and checked
      // after it.
      const sendAs = sendMethod(sendMode, sendKind, recipient);
      const relayOperation =
        operation === "send"
          ? fundsMethods.send === "relayer" && "transfer"
          : operation === "withdraw"
            ? fundsMethods.withdraw === "relayer" && "withdraw"
            : operation === "convert" &&
              conversionMethod === "relayer" &&
              "convert";
      const relayBeside = relayOperation
        ? besideSync(() =>
            fundsRelay(config, relayOperation, source, wallet.chainTime),
          )
        : undefined;
      // Back can leave a pending fee read without interrupting a sync, proof or submission.
      const quoteFor = async (
        shares: bigint | ((relay: PositionActionRelay) => bigint),
      ) => {
        if (!relayBeside) return;
        reviewSignal?.throwIfAborted();
        const direct = await untilAborted(relayBeside(), reviewSignal);
        reviewSignal?.throwIfAborted();
        const spend = typeof shares === "function" ? shares(direct) : shares;
        return untilAborted(newRootRelay(direct, source, spend), reviewSignal);
      };
      // A payment or withdrawal is also quoted on the batch route, where it is offered.
      const batchBeside =
        relayOperation === "transfer" || relayOperation === "withdraw"
          ? besideSync(() => batchGate(relayOperation, source))
          : undefined;
      // Whether a relayer's book lists orders, asked beside the sync too.
      const listedBeside =
        operation === "order" && orderType !== "rfq" && relayAvailable
          ? besideSync(() => sealMarketReady(config))
          : undefined;
      await synced;
      const unavailableOrder = (note: string): NonNullable<typeof review> => {
        const sold = reviewAmount(
          parseUnits(amount, selected.decimals),
          selected.decimals,
          selected.symbol,
          "nearest",
        );
        const floor = reviewAmount(
          parseUnits(minimum || "0", target.decimals),
          target.decimals,
          target.symbol,
          "down",
        );
        return {
          ...reviewFields(
            marketOrder ? en("Review swap") : en("Review limit order"),
            sold.text,
            en("Order terms"),
          ),
          amountTitle: sold.title,
          details: [
            { label: en("Sell from"), value: liveLabel(selected) },
            { label: en("Receive into"), value: liveLabel(target) },
          ],
          terms: [
            {
              label: marketOrder
                ? en("Receive at least")
                : en("You receive exactly"),
              value: floor.text,
              title: floor.title,
              emphasis: true,
            },
          ],
          note,
        };
      };
      // An order no relayer's book lists is never proved.
      if (
        operation === "order" &&
        orderType !== "rfq" &&
        !(listedBeside && (await listedBeside()))
      ) {
        setReview(
          unavailableOrder(
            en("Publishing requires an order hub for this deployment."),
          ),
        );
        return;
      }
      // What is free now: never notes an open order holds or an action in flight spends.
      const available = freeShares(wallet, source);
      const withdrawal = payoutBeside
        ? withdrawalRequest(
            await payoutBeside(),
            recipient,
            withdrawAll === source
              ? "max"
              : parseUnits(amount, selected.decimals),
            available,
          )
        : undefined;
      const shares: bigint = withdrawal
        ? withdrawal.sharesFor()
        : sharesBeside
          ? await sharesBeside()
          : useFullBalance
            ? available
            : parseUnits(amount, shareDecimals);
      if (shares <= 0n) throw new Error("Enter a positive amount.");
      // Refused here, before any proof, in the token: what is free now and what waits to settle.
      if (shares > available)
        throw (
          (await wallet.fundsTooLow(source, shares).catch(() => undefined)) ??
          new Error("The selected amount exceeds your available balance.")
        );
      if (operation === "order" && orderType === "rfq") {
        // The maker's quote is for the round's exact sale, and its fee is paid on top.
        const offer = rfq.selected;
        const sold = rfq.sellShares;
        if (!offer || sold === undefined || !offerLive(offer))
          throw new Error("This quote expired. Ask again.");
        if (sold + offer.feeShares > available)
          throw new Error(
            "Your balance can’t cover this trade and its relay fee. Choose a smaller amount.",
          );
        const into =
          positions.find(
            (p) => p.id.toLowerCase() === offer.buyPosition.toLowerCase(),
          ) ?? target;
        // Exactly what lands, after every fee: the maker's note, less the relayer's fee only if
        // that were paid from it. Today it is paid in the sold token, on top of the sale.
        const tradeReceive = rfqReceive(offer, {
          sell: {
            symbol: selected.symbol,
            decimals: selected.decimals,
            fee:
              positionShareUnits(
                selected,
                offer.feeShares,
                balances[source],
                "up",
              ) ?? (offer.feeShares + 10n ** 6n - 1n) / 10n ** 6n,
          },
          buy: { symbol: into.symbol, decimals: into.decimals },
        });
        const received = `${formatSwapAmount(tradeReceive.net, into.decimals, into.symbol, "nearest")} ${into.symbol}`;
        const selling = reviewAmount(
          parseUnits(amount, selected.decimals),
          selected.decimals,
          selected.symbol,
          "nearest",
        );
        /** What this review read from the notes: the balance, and the notes the trade spends. */
        const tradeNotes = () =>
          notesSignature({
            available: freeShares(wallet, source),
            plan: spendNotes(wallet.freeNotes(source), sold + offer.feeShares),
          });
        const tradeReview: NonNullable<typeof review> = {
          ...darkPoolReview(
            {
              ...reviewFields(
                en("Review trade"),
                selling.text,
                en("Trade terms"),
                en("Accept quote"),
              ),
              amountTitle: selling.title,
              tradeUsd: tradeValues(into, formatUnits(tradeReceive.net, into.decimals)),
              details: [{ label: en("Sell from"), value: liveLabel(selected) }],
              terms: [],
              note: "",
            },
            {
              offer,
              symbol: into.symbol as TokenSymbol,
              decimals: into.decimals,
              receive: tradeReceive,
              into: label(into),
              chosen: label(target),
              walletFallback: false,
            },
          ),
          // Submitted from the ticket's own button; the relayer submits the pair.
          publish: true,
          rfq: true,
          relayed: true,
          execute: async () => {
            const control = proofControl.current?.control;
            setProgressTitle(en("Swapping with a maker"));
            let sent = false;
            try {
              const settled = await rfq.accept(offer, (stage) => {
                setMessage(RFQ_STAGE_TEXT[stage]);
                if (stage === "proved") {
                  control?.submitting();
                  sent = true;
                }
              });
              return {
                hash: settled.transactionHash,
                received,
                // Its leg's trade hash: the record names the leg, which keeps what it sold.
                trade: settled.tradeHash,
                balancePending: settled.balancePending,
                result: [
                  en("Swap complete"),
                  en("Received"),
                  settled.balancePending
                    ? en(
                        "The swap settled. Refresh your account to see your updated balance.",
                      )
                    : en(
                        "A maker filled it in one private transaction. It’s in your balance.",
                      ),
                ],
              };
            } catch (failure) {
              const aborted = Boolean(control?.signal.aborted);
              // Never the public market from here: say so, and free what can be freed.
              const { reserved, deadline } = rfq.release(offer, aborted);
              if (aborted) throw failure;
              // A missing reservation is no evidence that a sent leg was rejected.
              throw new Error(
                makerFailureText(failure, sent || reserved, deadline),
              );
            }
          },
        };
        setReview(tradeReview);
        followSync(tradeReview, tradeNotes, () =>
          reviewOperation(minimum, estimate, solverGas, belowMarket),
        );
        return;
      }
      if (operation === "order") {
        const requested = parseUnits(minimum, target.decimals);
        if (requested <= 0n)
          throw new Error("Enter a positive minimum receive amount.");
        const seconds = marketOrder
          ? MARKET_ORDER_LIFETIME_SECONDS
          : expiryInMinutes(expiry) * 60;
        if (!Number.isSafeInteger(seconds) || seconds <= 0)
          throw new Error("Choose a positive expiry in minutes.");
        if (marketOrder && !marketAvailable)
          throw new Error("Choose two different assets for a market order.");
        // The protocol fee is the intent adapter's, read beside the sync: never assumed.
        const feeBps = await feeBpsBeside!();
        // A market order opens at what a solver can credit at once (the quote less the protocol
        // fee and the solver's gas) and falls to the minimum. A limit order is an auction whose
        // price never moves. What either receives after every fee, as the terms show it, is
        // computed with the same figures the intent is placed with (`trade-receive.ts`).
        const quoted =
          marketOrder && estimate ? parseUnits(estimate, target.decimals) : 0n;
        const bought = { symbol: target.symbol, decimals: target.decimals };
        /**
         * With a split first, its relay fee: in the sold token, on top of the order.
         */
        const receiveFor = (relayFee?: bigint) => {
          const fee = {
            symbol: selected.symbol,
            decimals: selected.decimals,
            amount: relayFee,
          };
          return marketOrder
            ? marketReceive({
                quote: quoted,
                minimum: requested,
                feeBps,
                solverGas: solverGas
                  ? parseUnits(solverGas, target.decimals)
                  : undefined,
                buy: bought,
                relayFee: fee,
              })
            : limitReceive({ amount: requested, relayFee: fee });
        };
        const startAmount = receiveFor().start;
        const schedule = (now: bigint) =>
          orderSchedule(
            config.fork?.chainId ?? config.chainId,
            marketOrder,
            startAmount > requested,
            now,
            seconds,
          );
        const timing = schedule(chainNow(wallet));
        const title = marketOrder
          ? en("Review swap")
          : en("Review limit order");
        // A public order names the reviewed inputs, or an exact new note
        // when the review includes a split. A maker quote uses the SDK pick.
        let canCommit = Boolean(connection);
        const readOrderFunds = () => {
          const free = wallet.freeNotes(source);
          return {
            free,
            available: free.reduce((sum, n) => sum + n.shares, 0n),
            plan: orderFunding({
              notes: free,
              shares,
              exposed: wallet.rfqExposedNotes(source),
              market: marketOrder,
              canCommit,
            }),
          };
        };
        let funds = readOrderFunds();
        // Even a sponsored split creates a fresh root. Check the gas wallet
        // only for a limit order that would actually need a commitment.
        if (
          !marketOrder &&
          connection &&
          funds.plan &&
          (funds.plan.route === "split" ||
            wallet.commitsRoot(source, shares, funds.plan.leaves)) &&
          !(await walletHasGas(connection))
        ) {
          canCommit = false;
          funds = readOrderFunds();
        }
        const orderNotesRead = () => notesSignature(readOrderFunds());
        const plan = funds.plan;
        if (!plan)
          throw new Error(
            "Collect your notes first, or choose a smaller amount.",
          );
        if (plan.route === "wallet") {
          const blocked = {
            ...unavailableOrder(
              connection
                ? en(
                    "Your wallet needs more ETH on this network to pay gas. Add ETH and try again.",
                  )
                : plan.resplit
                  ? REFRESH_NEEDS_WALLET
                  : LIMIT_NEEDS_WALLET,
            ),
            publish: true,
            needsFunding: true,
          };
          setReview(blocked);
          followSync(blocked, orderNotesRead, () =>
            reviewOperation(minimum, estimate, solverGas, belowMarket),
          );
          return;
        }
        const heldShares = plan.held;
        const entry = balances[source];
        const toAssets = (value: bigint) =>
          entry?.shares ? (value * entry.assets) / entry.shares : 0n;
        const heldAssets = toAssets(heldShares);
        const resplit = plan.resplit === true;
        let split = plan.route === "split";
        // The relayer sends the split when it serves transfers, on this quote, its fee from the
        // note split; otherwise the funding wallet sends it.
        let splitRelay:
          | { feeShares: bigint; relay: PositionActionRelay }
          | undefined;
        /** Why the split can't happen: the order then holds the whole note. */
        let hold: HoldReason | undefined =
          plan.route === "hold"
            ? connection
              ? "no-gas"
              : "no-payer"
            : undefined;
        if (split) {
          // The split's relay fee: the review waits for its quote.
          preparingFor(en("Getting fee…"));
          const relay = await splitQuote(source, shares);
          if (relay) splitRelay = { relay, feeShares: relay.fee?.shares ?? 0n };
          else if (!connection) hold = relayerDown ? "offline" : "no-payer";
          else if (marketOrder && !(await walletHasGas(connection)))
            hold = "no-gas";
          if (!hold && splitRelay)
            hold = splitFeeHold(funds.free, plan, shares, splitRelay.feeShares);
          if (hold && resplit)
            throw new Error(
              hold === "fee"
                ? en(
                    "Your balance can’t cover the order and the fee to refresh notes a maker saw. Choose a smaller amount.",
                  )
                : REFRESH_NEEDS_WALLET,
            );
          if (hold) {
            split = false;
            splitRelay = undefined;
          }
        }
        const preparation = orderPreparation({
          market: marketOrder,
          symbol: selected.symbol,
          decimals: selected.decimals,
          amount: parseUnits(amount, selected.decimals),
          funds:
            !marketOrder && entry?.shares
              ? {
                  held: heldAssets,
                  afterHold: toAssets(funds.available - heldShares),
                  splitHeld: toAssets(shares),
                  afterSplit: split
                    ? toAssets(
                        funds.available -
                          shares -
                          (splitRelay?.feeShares ?? 0n),
                      )
                    : undefined,
                }
              : undefined,
          split: split
            ? {
                fee: splitRelay ? toAssets(splitRelay.feeShares) : undefined,
                // A note a maker saw is always split: holding it whole isn't offered.
                held: resplit ? undefined : heldAssets,
              }
            : undefined,
          hold: hold ? { held: heldAssets, reason: hold } : undefined,
        });
        const orderNote = orderReviewNote(marketOrder)
          .split("\n")
          .map((text) => say(text))
          .join("\n");
        // The order's price: what one sold unit must bring at least.
        const price = Number(minimum) / Number(amount);
        const priceText = `1 ${selected.symbol} = ${
          Number.isFinite(price) ? Number(price.toPrecision(6)) : "—"
        } ${target.symbol}`;
        /**
         * The order's terms, with what one way of placing it adds, its network cost and, with a
         * split first, the split's relay fee: what it receives after every fee, in bold.
         */
        const terms = (
          added: readonly { label: string; value: string }[],
          network: { label: string; value: string },
          relayFee?: bigint,
        ) =>
          orderTerms({
            symbol: target.symbol,
            decimals: target.decimals,
            receive: receiveFor(relayFee),
            auctionSeconds: Number(timing.auctionEnd - timing.auctionStart),
            expiresAt: Number(timing.expiresAt) * 1000,
            added,
            network,
          });
        const sold = reviewAmount(
          parseUnits(amount, selected.decimals),
          selected.decimals,
          selected.symbol,
          "nearest",
        );
        const floor = reviewAmount(
          requested,
          target.decimals,
          target.symbol,
          "down",
        );
        /** The order's own proof, then its publication. */
        /** The intent confirming asks of the wallet, with the chain's clock at `now`. */
        const intentRequest = (
          now: bigint,
          notes: readonly bigint[] | undefined,
        ): IntentRequest => ({
          notes: notes?.map(hex32),
          sellPosition: source,
          buyPosition: destination,
          sellShares: shares,
          startAmount,
          endAmount: requested,
          ...schedule(now),
        });
        /**
         * The proof made while this review was read, when it is for these notes and still fresh:
         * adopted, its progress on the proof screen until it is in. Otherwise it is dropped. The
         * wallet uses it only for exactly the statement it rebuilds (`placeIntent`).
         */
        /**
         * Proving an order while its review is read needs a second prover beside the wallet's; on
         * the hash-based pool the order is proved once it is confirmed.
         */
        const speculate = () => {};
        /** The way picked in the review: split first (the default) or hold the note whole. */
        const way = { hold: false };
        const placeOrder = async (notes: bigint[] | undefined) => {
          // The chain's clock now, so neither reading the review nor proving eats the auction.
          const provingAt = Date.now();
          if (
            intentRows.filter((row) => row.status === "open").length >=
            ORDER_SLOTS - 1
          )
            throw new Error(
              en("Every order slot is in use. Cancel an open order first."),
            );
          // No order is proved that no book would list (`seal-market.ts`).
          if (!(await sealMarketReady(config)))
            throw new Error(MARKET_NOT_LISTED);
          // A swap fills at once: newer notes name the pool's current root, which its fill
          // commits. A limit order fills later, so newer notes need a root committed first: the
          // funding wallet sends it.
          if (
            !marketOrder &&
            !connection &&
            wallet.commitsRoot(source, shares, notes)
          )
            throw new Error(LIMIT_NEEDS_WALLET);
          const placed = await wallet.placeIntent({
            ...intentRequest(chainNow(wallet), notes),
            market: marketOrder,
            ...(!marketOrder && connection
              ? {
                  rootCommit: {
                    commit: async () => {
                      const tx = await (
                        await signer()
                      ).sendTransaction({
                        to: config.sealPool!.pool,
                        data: SEAL_POOL.encodeFunctionData("commitRoot"),
                      });
                      await tx.wait();
                    },
                  },
                }
              : {}),
          });
          const provedAt = Date.now();
          const control = proofControl.current?.control;
          if (marketOrder && control && !control.signal.aborted)
            control.submitting();
          await viaRelayer(() => publishSealIntent(config, placed.intent));
          // Accepted: a reload from here on doesn't send it again.
          wallet.intentPublished(placed.id);
          orderChime.published(placed.id);
          // A swap stays on the Swap page, step by step, until it fills or expires.
          if (marketOrder)
            setMarketSwap(
              startMarketSwap({
                id: placed.id,
                chainId: config.chainId,
                terms: placed.intent.terms,
                sell: { position: source, symbol: selected.symbol, amount },
                buy: {
                  position: destination,
                  symbol: target.symbol,
                  decimals: target.decimals,
                },
                provingAt,
                provedAt,
                publishedAt: Date.now(),
              }),
            );
          return placed.id;
        };
        const choice: ReviewChoice | undefined = preparation.ways && {
          legend: en("How to place it"),
          options: preparation.ways.map((option) => ({
            id: option.id,
            label: option.label,
            detail: option.detail,
            review: {
              terms: terms(option.terms, option.network, option.relayFee),
              proofNote: option.proofNote,
              note: option.note,
            },
          })),
          onChange: (id) => {
            way.hold = id === "hold";
          },
        };
        /** What this review read from the notes: the balance, and the notes the order spends. */
        const reviewedNotes = notesSignature(funds);
        const orderReview: NonNullable<typeof review> = {
          ...reviewFields(
            title,
            sold.text,
            en("Order terms"),
            marketOrder ? en("Confirm swap") : en("Publish limit order"),
          ),
          amountTitle: sold.title,
          publish: true,
          marketSwap: marketOrder,
          // Published through the relayer, and its fees priced at the gas price now.
          relayed: true,
          noteTip: marketOrder ? undefined : orderNote,
          // Two proofs read as one action: a quiet line, and a choice to hold the note whole.
          proofNote: preparation.proofNote,
          choice,
          tradeUsd: tradeValues(target, minimum),
          receive: {
            symbol: target.symbol as TokenSymbol,
            amount: floor.text,
            title: floor.title,
            // A limit order's fill credits exactly its amount; a swap's, at least its minimum.
            label: marketOrder ? en("Receive at least") : en("You receive"),
          },
          caption: marketOrder ? undefined : (
            <Live
              text={() => (
                <Rich
                  text="At <strong>{price}</strong> or better"
                  values={{ price: priceText }}
                  tags={{ strong: (text) => <strong>{text}</strong> }}
                />
              )}
            />
          ),
          details: [
            { label: en("Sell from"), value: liveLabel(selected) },
            { label: en("Receive into"), value: liveLabel(target) },
          ],
          // A market quote well below the reference prices is said again before it is placed.
          note: marketOrder ? (
            [
              belowMarket !== undefined
                ? belowMarketText(belowMarket)
                : undefined,
              orderNote,
            ]
              .filter(Boolean)
              .join(" ")
          ) : hold === "no-payer" && preparation.note ? (
            <LimitHoldNote text={preparation.note} connect={openOrderWallet} />
          ) : (
            preparation.note
          ),
          terms: terms(
            preparation.terms,
            preparation.network,
            preparation.relayFee,
          ),
          execute: async () => {
            // Confirmed before the sync beside this review finished: `run` waited for it. Notes
            // that changed meanwhile are never placed on terms reviewed for others.
            if (syncPlan === "beside" && orderNotesRead() !== reviewedNotes)
              throw new Error(
                marketOrder
                  ? en(
                      "Your balance changed while you reviewed. Review the swap again.",
                    )
                  : en(
                      "Your balance changed while you reviewed. Review the limit order again.",
                    ),
              );
            let notes = plan.leaves;
            // Held whole when the review's choice says so: the order then runs one proof.
            const splitting = resplit || (split && !way.hold);
            // Refused before the split is paid for: its new notes need a root committed before
            // a limit order can rest on them, and only a connected wallet sends that commit.
            if (splitting && !marketOrder && !connection)
              throw new Error(LIMIT_SPLIT_NEEDS_WALLET);
            if (splitting) {
              // The first of two proofs, shown as one progress: break the note into the
              // order's exact note and the rest.
              setOrderStep(0);
              try {
                const exact = BigInt(
                  (
                    await wallet.split(
                      splitRelay ? undefined : await signer(),
                      source,
                      shares,
                      undefined,
                      splitRelay?.relay,
                    )
                  ).commitment,
                );
                // The order sells the new note once this device has synced it.
                for (
                  let attempt = 0;
                  !wallet.spendable.some((n) => n.proof.leaf === exact);
                  attempt++
                ) {
                  if (attempt >= 20)
                    throw new Error(
                      marketOrder
                        ? en(
                            "Your balance is ready but hasn’t synced to this device yet. Review the swap again in a minute.",
                          )
                        : en(
                            "Your balance is ready but hasn’t synced to this device yet. Review the limit order again in a minute.",
                          ),
                    );
                  setMessage(en("Getting your balance ready."));
                  await new Promise((done) => setTimeout(done, 3000));
                  await wallet.sync();
                }
                notes = [exact];
              } catch (failure) {
                // Said as the part that stopped, unless the person cancelled it.
                if (proofControl.current?.control.signal.aborted) throw failure;
                throw new Error(
                  marketOrder
                    ? en`Preparing your balance stopped, so the swap wasn’t placed. ${errorText(failure)}`
                    : en`Preparing your balance stopped, so the limit order wasn’t placed. ${errorText(failure)}`,
                );
              }
              // The second proof: the order's own.
              setOrderStep(1);
              proofControl.current?.control.beginProof();
            }
            try {
              return await placeOrder(notes);
            } catch (failure) {
              if (!splitting || proofControl.current?.control.signal.aborted)
                throw failure;
              throw new Error(
                marketOrder
                  ? en`Your balance is ready, but the swap wasn’t placed. ${errorText(failure)}`
                  : en`Your balance is ready, but the limit order wasn’t placed. ${errorText(failure)}`,
              );
            }
          },
        };
        setReview(orderReview);
        followSync(
          orderReview,
          orderNotesRead,
          () => reviewOperation(minimum, estimate, solverGas, belowMarket),
          speculate,
        );
      } else if (operation === "convert") {
        if (
          selected.mode === target.mode ||
          selected.underlying.toLowerCase() !== target.underlying.toLowerCase()
        )
          throw new Error(
            "Choose distinct idle and Aave positions for the same asset.",
          );
        const relay = await quoteFor(shares);
        const relayFee = relay?.publicFee ?? 0n;
        const payout = await readPayoutQuote(
          wallet.sdk.options,
          source,
          shares,
        );
        if (relay && payout.assets <= relayFee)
          throw new Error(
            "The conversion is too small to cover its relay fee.",
          );
        const adapter = wallet.sdk.options.adapters?.convert;
        if (!adapter)
          throw new Error("This deployment has no conversion adapter");
        const assets = payoutAssets(payout, adapter, relay);
        const exitProblem = await aaveExitProblem(config, selected, assets);
        if (exitProblem) throw new Error(exitProblem);
        const minAssets = ((assets - relayFee) * 995n) / 1000n;
        const expected: bigint = await previewDeposit(
          wallet,
          destination,
          minAssets,
        );
        const minShares = (expected * 995n) / 1000n;
        if (minAssets <= 0n || minShares <= 0n)
          throw new Error("Enter a larger conversion amount.");
        const assetText = (value: bigint, rounding: AmountRounding) =>
          `${reviewedAmount(value, selected.decimals, selected.symbol, rounding)} ${selected.symbol}`;
        const conversionLinks = exitWarnings({
          logs: wallet.view?.logs ?? [],
          position: source,
          shares,
        });
        setReview({
          ...reviewFields(
            assetYieldConversion
              ? startingYield
                ? en("Review · Earn with Aave")
                : en("Review · Stop earning")
              : en("Review conversion"),
            assetYieldConversion
              ? assetText(assets, "nearest")
              : selectedShares(shares, "nearest"),
            en("Conversion terms"),
            assetYieldConversion
              ? en("Generate conversion proof")
              : en("Confirm conversion"),
          ),
          submissionMethod: relay ? "relayer" : "wallet",
          relayed: Boolean(relay),
          convertedAssets: assetYieldConversion ? assets : undefined,
          // A conversion's sold shares are public: exactly a public credit's shares link to it.
          recipientCheck: conversionLinks.length
            ? { warnings: conversionLinks, remember: async () => {} }
            : undefined,
          details: [
            { label: en("From"), value: liveLabel(selected) },
            { label: en("To"), value: liveLabel(target) },
          ],
          note: assetYieldConversion
            ? startingYield
              ? en(
                  "The funds will earn variable yield through Aave in your private account.",
                )
              : en`The redeemed ${selected.symbol} stays in your private account as an idle balance.`
            : en("The converted position stays in your private account."),
          terms: [
            {
              label: assetYieldConversion
                ? relay
                  ? en("Expected after fees")
                  : en("Minimum receive")
                : en("Minimum underlying"),
              value:
                relay && assetYieldConversion
                  ? assetText(assets - relayFee, "nearest")
                  : assetText(minAssets, "down"),
              emphasis: assetYieldConversion,
            },
            ...(assetYieldConversion
              ? []
              : [
                  {
                    label: en("Minimum destination shares"),
                    value: formatTokenAmount(
                      minShares,
                      balances[destination]?.shareDecimals ??
                        shareDecimalsOf(target),
                      `${target.symbol} shares`,
                      "down",
                    ),
                    title: formatUnits(
                      minShares,
                      balances[destination]?.shareDecimals ??
                        shareDecimalsOf(target),
                    ),
                    emphasis: true,
                  },
                ]),
            relay
              ? {
                  label: en("Relay fee"),
                  value: `${reviewedAmount(relayFee, selected.decimals, selected.symbol, "up")} ${selected.symbol}`,
                }
              : { label: en("Network gas"), value: en("Paid in ETH") },
          ],
          execute: async () =>
            wallet.convert(
              relay ? undefined : await signer(),
              source,
              destination,
              shares,
              minShares,
              relay,
            ),
        });
      } else if (operation === "withdraw" || operation === "send") {
        const method = fundsMethods[operation];
        // Said before the review, not after its confirm: no wallet can send it, nor the relayer.
        if (method === "wallet" && !connection && relayerDown)
          throw new RelayerUnreachableError();
        let relay = await quoteFor(withdrawal?.sharesFor ?? shares);
        const actionSigner = () => (relay ? undefined : signer());
        let feeShares = relay?.fee?.shares ?? 0n;
        /** The way picked in the review: a batch slot (`batchOffer`), or its own transaction. */
        const way: {
          slot?: () => { relay: PositionActionRelay; use: unknown } | undefined;
        } = {};
        // A payment its recipient claims (a reclaimable one, or a link) arrives whole: it carries
        // their claim fee too, today's relayed claim quote plus a margin (send-fees.ts). The claim
        // is a transfer in this position. Claimed soon after it is sent, it also commits the pool's
        // current root inline, which costs more than the margin: so the quote has that priced in.
        // Unquoted, the claim takes its fee from the payment. A slow quote never holds up the
        // review: the send's own quote stands in.
        const claimable = operation === "send" && sendAs !== "direct";
        const claimQuote = !claimable
          ? undefined
          : relay?.newRoot
            ? feeShares
            : relay || canRelaySend
              ? await Promise.race([
                  (relay?.requote
                    ? relay.requote(true)
                    : fundsRelay(
                        config,
                        "transfer",
                        source,
                        wallet.chainTime,
                        true,
                      )
                  )
                    .then((quoted) => quoted.fee?.shares ?? 0n)
                    .catch(() => relay && feeShares),
                  new Promise<bigint | undefined>((done) =>
                    setTimeout(
                      () => done(relay && feeShares),
                      CLAIM_QUOTE_WAIT_MS,
                    ),
                  ),
                ])
              : undefined;
        const claimFee = !claimable
          ? undefined
          : claimQuote === undefined
            ? null
            : fundedClaimFee(claimQuote);
        const planFor = (relayFee: bigint) =>
          operation === "send"
            ? paymentPlan({
                requested: shares,
                available,
                relayFee,
                claimFee: claimFee ?? 0n,
              })
            : undefined;
        /** A payment's debit at a relay fee of `fee`, claim fee in; undefined if it can't fit. */
        const debitFor = (fee: bigint) => {
          const plan = planFor(fee);
          return plan && !("max" in plan) ? plan.debit : undefined;
        };
        // A payment's notes pay its relay and claim fees too. When only notes newer than every
        // committed root hold all of it, the fee shown prices the inline commit in: the SDK proves
        // with the reviewed quote and refuses a costlier one asked after (`RelayFeeRoseError`).
        if (operation === "send") {
          relay = await untilAborted(
            rootPricedRelay(relay, debitFor, (debit) =>
              wallet.commitsRoot(source, debit),
            ),
            reviewSignal,
          );
          feeShares = relay?.fee?.shares ?? 0n;
        }
        /**
         * What the spend takes from the notes at `quoted`'s fee: a withdrawal's shares, its fee
         * out of them, or a payment's debit, its relay and claim fees with it.
         */
        const spentWith = (quoted: PositionActionRelay) =>
          withdrawal
            ? withdrawal.sharesFor(quoted)
            : (debitFor(quoted.fee?.shares ?? 0n) ?? shares);
        // The batch route beside the direct one (`batchOffer`): offered only when its default slot
        // costs less. Like the direct quote, it has the inline commit priced in when what the spend
        // takes at the slot's fee (a payment's relay and claim fees too) names the current root.
        const gate =
          relay && batchBeside
            ? await untilAborted(
                optionalBatchQuote(
                  batchBeside().then(
                    (batch) => batch && gateFor(batch, spentWith(batch.relay)),
                  ),
                ),
                reviewSignal,
              )
            : undefined;
        const sendPlan = planFor(feeShares);
        if (sendPlan && "max" in sendPlan)
          throw new Error(
            `After fees, you can send at most ${
              requestedTransfer
                ? `${reviewedAmount(await previewRedeem(wallet, source, sendPlan.max), selected.decimals, selected.symbol, "down")} ${selected.symbol}`
                : selectedShares(sendPlan.max, "down")
            }.`,
          );
        // In the asset when the amount was entered in it, else in position shares.
        const shown = async (value: bigint) =>
          requestedTransfer ? previewRedeem(wallet, source, value) : value;
        const unit = (value: bigint, rounding: AmountRounding) =>
          requestedTransfer
            ? `${reviewedAmount(value, selected.decimals, selected.symbol, rounding)} ${selected.symbol}`
            : selectedShares(value, rounding);
        type Plan = Exclude<NonNullable<typeof sendPlan>, { max: bigint }>;
        const receiveOf = async (route: Plan) =>
          requestedTransfer && !route.whole
            ? parseUnits(amount, selected.decimals)
            : await shown(route.shares);
        const relayTerm = relay
          ? {
              label: en("Relay fee"),
              value:
                operation === "withdraw"
                  ? `${reviewedAmount(relay.publicFee ?? 0n, selected.decimals, selected.symbol, "up")} ${selected.symbol}`
                  : selectedShares(feeShares, "up"),
            }
          : {
              label: en("Network gas"),
              value: en("Paid in ETH"),
            };
        if (withdrawal) {
          const { address } = withdrawal;
          const direct = withdrawal.price(relay);
          const exitProblem = await aaveExitProblem(
            config,
            selected,
            direct.assets,
          );
          if (exitProblem) throw new Error(exitProblem);
          // ETH is paid with a call: a recipient that refuses it may never get it out of the pool.
          const deployment = config.sealPool;
          const check = await recipientCheck(
            session,
            "withdraw",
            address,
            connection?.signer.provider ?? undefined,
            connection?.address,
            [],
            isEth(source) && deployment
              ? {
                  chainId: config.chainId,
                  pool: config.pool,
                  amount: direct.net,
                  depositAddressFactories: [
                    deployment.depositAddressFactory,
                    deployment.previousDepositAddressFactory,
                  ].filter((factory) => factory !== undefined),
                }
              : undefined,
          );
          const tokens = (units: bigint, rounding: AmountRounding) =>
            withdrawalAmount(selected, units, rounding);
          const describe = (plan: typeof direct, window?: BatchWindow) => {
            const arrives = reviewAmount(
              plan.net,
              selected.decimals,
              selected.symbol,
              "down",
            );
            const fee = tokens(plan.fee, "up");
            const display = tokens(plan.net, "down");
            const review = {
              amount: display,
              amountTitle: en`${arrives.title ?? arrives.text} · ${formatUnits(plan.shares, shareDecimals)} ${selected.symbol} shares`,
              terms: [
                {
                  label:
                    selected.mode === "aave"
                      ? en("Estimated payout")
                      : en("Wallet receives"),
                  value: display,
                  title: arrives.title,
                  emphasis: true,
                },
                relay ? { label: en("Relay fee"), value: fee } : relayTerm,
                {
                  label: en("Total from balance"),
                  value: tokens(plan.debit, "up"),
                  title: reviewAmount(
                    plan.debit,
                    selected.decimals,
                    selected.symbol,
                    "up",
                  ).title,
                },
                ...(window ? [batchTerm(window)] : []),
                {
                  label: en("Paid out by"),
                  value: plan.split ? en("Aave") : en("SealPool"),
                },
              ],
              recipientCheck: check && {
                ...check,
                warnings: [
                  ...check.warnings,
                  ...exitWarnings({
                    logs: wallet.view?.logs ?? [],
                    position: source,
                    shares: plan.shares,
                  }),
                ],
              },
            };
            return {
              fee,
              units: plan.fee,
              review,
              spends: plan.shares,
              use: { plan, display },
            };
          };
          const now = describe(direct);
          // Not to a contract that a batch payout's gas can't pay (`ethPayoutCheck`).
          const withdrawSettlement =
            check?.batch === false
              ? undefined
              : await batchOffer({
                  gate,
                  now: en("Unshield now"),
                  direct: now,
                  slot: async (slotRelay, window) => {
                    const plan = withdrawal.price(slotRelay);
                    if (
                      !slotRelay.newRoot &&
                      wallet.commitsRoot(source, plan.shares)
                    )
                      throw new Error(
                        "The relayer's fee doesn't cover these notes yet: ask it for a new quote.",
                      );
                    return describe(plan, window);
                  },
                  hold: {
                    spend: "withdrawal",
                    position: source,
                    note: WITHDRAWAL_PUBLIC,
                  },
                });
          setReview({
            ...reviewFields(
              en("Review unshielding"),
              now.review.amount,
              en("Withdrawal terms"),
              en("Confirm unshielding"),
            ),
            ...now.review,
            convertedAssets: direct.assets,
            submissionMethod: method,
            relayed: method === "relayer",
            details: [
              { label: en("From"), value: liveLabel(selected) },
              { label: en("To"), value: withdrawalAddress(address) },
            ],
            note: WITHDRAWAL_PUBLIC,
            caption:
              selected.mode === "aave"
                ? en(
                    "Aave yield and rounding can change the final payout slightly.",
                  )
                : undefined,
            noticesBeforeConfirm: [WITHDRAWAL_HISTORY_NOTICE],
            settlement: withdrawSettlement?.offer,
            execute: async () => {
              const choice = withdrawSettlement?.chosen();
              const { plan, display } = choice?.use ?? now.use;
              const chosen = choice?.relay ?? relay;
              const sent = await wallet.withdraw(
                await actionSigner(),
                source,
                plan.shares,
                address,
                plan.minAssets,
                // If the inputs now need a costlier quote, return to review.
                // The SDK must never substitute a new fee after confirmation.
                chosen && { ...chosen, requote: undefined },
              );
              if (sent.batch)
                return { batch: sent.batch, display, entryAmount: plan.assets };
              const paid = settledWithdrawal(
                wallet.view?.logs ?? [],
                sent.transactionHash,
                source,
                address,
                plan.shares,
              );
              return {
                hash: sent.transactionHash,
                entryAmount: paid?.assets,
                ...(paid?.deferred
                  ? { result: DEFERRED_RESULT }
                  : { received: paid && tokens(paid.net, "down") }),
              };
            },
          });
        } else if (sendAs === "link") {
          // A link's payment has its plan (above) too: whoever claims it gets the amount.
          const plan = sendPlan!;
          const assets = requestedTransfer
            ? await receiveOf(plan)
            : await previewRedeem(wallet, source, plan.shares);
          const display = `${reviewedAmount(assets, selected.decimals, selected.symbol, "nearest")} ${selected.symbol}`;
          const fees = paymentTerms({
            receive: await receiveOf(plan),
            relayFee: relay ? await shown(feeShares) : undefined,
            claimFee:
              typeof claimFee === "bigint" ? await shown(claimFee) : claimFee,
            format: unit,
          });
          // The bearer can spend everything on the link, including its claim fee.
          const carried = await previewRedeem(wallet, source, plan.carried);
          const cap = linkCapError(
            selected.symbol as TokenSymbol,
            formatUnits(carried, selected.decimals),
          );
          if (cap) throw new Error(cap);
          const linkMinutes = expiryInMinutes(linkExpiryChoice);
          const expiryProblem = linkExpiryError(linkMinutes);
          if (expiryProblem) throw new Error(expiryProblem);
          const expiresAt = linkExpiry(linkMinutes);
          // A link settles in its own transaction, never in a batch: its keys come from the funding
          // note (SPEC §1.2), so a slot that never settled would leave them to the note's next link.
          setReview({
            ...reviewFields(
              en("Review payment link"),
              display,
              en("Link terms"),
              en("Create payment link"),
            ),
            submissionMethod: method,
            relayed: method === "relayer",
            action: "link",
            details: [
              { label: en("From"), value: liveLabel(selected) },
              { label: en("To"), value: en("Whoever opens the link first") },
            ],
            note: LINK_NOTE,
            caption: plan.whole
              ? en("Your whole balance, less fees")
              : undefined,
            convertedAssets: plan.whole ? assets : undefined,
            terms: linkTerms(),
            proofNote:
              typeof claimFee === "bigint" ? CLAIM_FEE_NOTE : undefined,
            execute: async () => {
              const sent = await wallet.transfer(
                await actionSigner(),
                source,
                plan.carried,
                "link",
                relay,
              );
              wallet.linkExpiry(sent.commitment, expiresAt);
              // The entry names the link's payment, so Activity reads where the link stands.
              return {
                link: paymentLinkUrl(sent.file, expiresAt),
                display,
                activityId: `link:${BigInt(sent.commitment)}`,
                hash: sent.transactionHash,
                ...(sent.batch ? { batch: sent.batch } : {}),
              };
            },
          });
          function linkTerms() {
            return [
              ...fees,
              {
                label: en("Link works until"),
                value: (
                  <Live
                    text={() =>
                      new Date(expiresAt).toLocaleString(dateLocale())
                    }
                  />
                ),
              },
              { label: en("Proof"), value: en("Generated on this device") },
            ];
          }
        } else {
          if (isSandboxAddress(recipient))
            throw new Error(SANDBOX_ADDRESS_PROBLEM);
          const receiver = parsePaymentAddress(recipient);
          const direct = sendAs === "direct";
          const name = addressName(recipient, known);
          const canonical = canonicalContactAddress(recipient, config.chainId);
          const contact = contacts.find((entry) => entry.address === canonical);
          // A payment to an address always has its plan (above): the amount arrives whole.
          const plan = sendPlan!;
          const receive = await receiveOf(plan);
          /** The hero amount of a plan: what arrives. */
          const heroOf = (route: Plan, arrives: bigint) =>
            route.whole
              ? unit(arrives, "nearest")
              : requestedTransfer
                ? reviewAmount(
                    arrives,
                    selected.decimals,
                    selected.symbol,
                    "nearest",
                  ).text
                : selectedShares(route.shares, "nearest");
          const termsAt = async (
            route: Plan = plan,
            fee = feeShares,
            settles?: ReturnType<typeof batchTerm>,
          ) => [
            ...paymentTerms({
              receive: await receiveOf(route),
              relayFee: relay ? await shown(fee) : undefined,
              claimFee:
                typeof claimFee === "bigint" ? await shown(claimFee) : claimFee,
              format: unit,
            }),
            ...(settles ? [settles] : []),
            ...(requestedTransfer
              ? [
                  {
                    label: en("Position shares sent"),
                    value: reviewedAmount(
                      route.carried,
                      shareDecimals,
                      `${selected.symbol} shares`,
                      "nearest",
                    ),
                    title: formatUnits(route.carried, shareDecimals),
                  },
                ]
              : []),
            {
              label: en("Public"),
              value: en("Only that a private payment happened"),
            },
            { label: en("Proof"), value: en("Generated on this device") },
          ];
          const paymentNote = direct
            ? en(
                "Final once it confirms: it arrives in their balance with nothing to claim. You can’t take it back, and you won’t see when they spend it.",
              )
            : en(
                "You get a link to send them; they open it to claim. If they don’t claim it within 7 days, you can take it back.",
              );
          // On a batch slot its lower fee leaves the plan as it is, or a Max payment carries more.
          const paymentSettlement = await batchOffer({
            gate,
            direct: {
              fee: unit(await shown(feeShares), "up"),
              units: feeShares,
              review: { terms: await termsAt() },
            },
            slot: async (slotRelay, window) => {
              const slotFee = slotRelay.fee?.shares ?? 0n;
              const slotPlan = paymentPlan({
                requested: shares,
                available,
                relayFee: slotFee,
                claimFee: claimFee ?? 0n,
              });
              if ("max" in slotPlan)
                throw new Error("The payment doesn’t fit this batch slot.");
              // Offered only when its fee is the one proved (`rootPricedRelay`).
              if (!slotRelay.newRoot && wallet.commitsRoot(source, slotPlan.debit))
                throw new Error(
                  "The relayer's fee doesn't cover these notes yet: ask it for a new quote.",
                );
              const slotReceive = await receiveOf(slotPlan);
              return {
                fee: unit(await shown(slotFee), "up"),
                units: slotFee,
                review: {
                  amount: heroOf(slotPlan, slotReceive),
                  terms: await termsAt(slotPlan, slotFee, batchTerm(window)),
                },
                use: { plan: slotPlan, receive: slotReceive },
                spends: slotPlan.debit,
              };
            },
            hold: {
              spend: "payment",
              position: source,
              note: paymentNote,
              ...(direct && groupRoute
                ? {
                    several: () => {
                      setReview(undefined);
                      setSeveralAsked((n) => n + 1);
                    },
                  }
                : {}),
            },
          });
          way.slot = paymentSettlement?.chosen;
          setReview({
            ...reviewFields(
              direct
                ? en("Review direct payment")
                : en("Review reclaimable payment"),
              heroOf(plan, receive),
              direct ? en("Payment terms") : en("Transfer terms"),
              direct ? en("Confirm payment") : en("Confirm transfer"),
            ),
            caption: plan.whole
              ? en("Your whole balance, less fees")
              : undefined,
            convertedAssets: plan.whole ? receive : undefined,
            submissionMethod: method,
            relayed: method === "relayer",
            action: direct ? "direct" : undefined,
            paymentRecipient: { address: canonical, name: contact?.name ?? "" },
            recipientCheck: await recipientCheck(session, "payment", canonical),
            details: [
              { label: en("From"), value: liveLabel(selected) },
              {
                label: en("To"),
                value: (
                  <div className="review-payment-address">
                    <SealAddressChip
                      address={canonical}
                      name={name}
                      size={22}
                    />
                    <Live
                      text={() => (
                        <CopyButton
                          text={canonical}
                          label={t("Copy address")}
                          className="text-button"
                        />
                      )}
                    />
                  </div>
                ),
              },
              {
                label: en("Arrives"),
                value: direct
                  ? en("Direct · final, nothing to claim")
                  : en("Reclaimable · they claim it"),
              },
            ],
            note: paymentNote,
            terms: await termsAt(),
            settlement: paymentSettlement?.offer,
            proofNote:
              typeof claimFee === "bigint" ? CLAIM_FEE_NOTE : undefined,
            execute: async () => {
              const picked = way.slot?.();
              const paying = picked?.relay ?? relay;
              const route = (picked?.use as
                | { plan: Plan; receive: bigint }
                | undefined) ?? { plan, receive };
              const sent = direct
                ? await wallet.directSend(
                    await actionSigner(),
                    source,
                    route.plan.shares,
                    paymentAddress(receiver),
                    paying,
                  )
                : await wallet.transfer(
                    await actionSigner(),
                    source,
                    route.plan.carried,
                    paymentAddress(receiver),
                    paying,
                  );
              // Keep the shareable file even when the compact link works.
              const link = (() => {
                try {
                  return paymentLinkUrl(sent.file);
                } catch {
                  return undefined;
                }
              })();
              // Sent by the funding wallet while the relayer's memo store couldn't be reached: it
              // went out without its message, so its recipient needs the file.
              const undelivered = await walletPaymentUndelivered(
                () => memoStoreFor(config),
                sent.file.memo,
                memoUndelivered,
              );
              return {
                hash: sent.transactionHash,
                link,
                paymentFile: paymentFileDownload(sent.file),
                ...(undelivered ? { undelivered: true } : {}),
                // Queued for a batch: what it carries, recorded once it settles.
                ...(sent.batch
                  ? {
                      batch: sent.batch,
                      display: heroOf(route.plan, route.receive),
                      ...(route.plan.whole
                        ? { entryAmount: route.receive }
                        : {}),
                    }
                  : {}),
              };
            },
          });
        }
      }
    }
  }
  function confirmReview(recipientName?: string) {
    if (!review?.execute || !session || working.current) return;
    const submit = review.execute;
    // A first step (a refresh) goes straight on to the review it was for: no receipt between.
    const next = review.next;
    let continuing = false;
    /** The action failed part way: its steps stay beside the error. */
    let stopped = false;
    const limitOrder = operation === "order" && orderType === "limit";
    const resultCopy = {
      collection: [
        en("Payments collected"),
        en("Proofs submitted"),
        en("Your private balance has been updated."),
      ],
      deposit: [
        en("Shielding complete"),
        en("Deposited"),
        en("Your private balance has been updated."),
      ],
      withdraw: [
        en("Unshielding complete"),
        en("Withdrawn"),
        en("Sent to the wallet address you reviewed."),
      ],
      convert: [
        en("Conversion complete"),
        en("Converted"),
        assetYieldConversion
          ? startingYield
            ? en("Your funds are now earning variable yield through Aave.")
            : en`The redeemed ${selected.symbol} is available in your private balance.`
          : en("Your private position has been updated."),
      ],
      order: limitOrder
        ? [
            en("Limit order published"),
            en("Offered"),
            en("Your funds remain available until the order fills."),
          ]
        : [
            // Published, not yet filled: a solver fills it within the auction.
            en("Swap order published"),
            en("Offered"),
            en(
              "A solver fills it within about a minute, at your minimum or better. Your funds stay in your account until then.",
            ),
          ],
      send: [
        en("Transfer sent"),
        en("Sent"),
        automaticDelivery
          ? en(
              "The relayer is delivering it to their Transfers, ready to claim. The link is a backup: only their account can open it. Unclaimed after 7 days, you can take it back.",
            )
          : en(
              "Send them the link: opening it lists the payment for them to claim. Only their account can open it. Unclaimed after 7 days, you can take it back.",
            ),
      ],
      link: [
        en("Payment link ready"),
        en("In the link"),
        en(
          "Share the link with the person you’re paying, privately: anyone who has it can claim it. Follow it in Transfers.",
        ),
      ],
      direct: [
        en("Payment sent"),
        en("Sent"),
        automaticDelivery
          ? en(
              "It’s final, with nothing for them to claim. The relayer delivers it to their balance. Send them the link too: opening it adds the payment at once. Only their account can open it.",
            )
          : en(
              "It’s final, with nothing for them to claim. Send them the link: opening it adds the payment to their balance. Only their account can open it.",
            ),
      ],
      move: [
        en("Moved to main balance"),
        en("Moved"),
        en("It’s ready to spend, swap or withdraw."),
      ],
      claim: [
        en("Payment claimed"),
        en("Claimed"),
        en("It’s in your main balance."),
      ],
      reclaim: [
        en("Payment taken back"),
        en("Back in your balance"),
        en("It’s in your main balance again."),
      ],
      refresh: [
        en("Notes refreshed"),
        en("Refreshed"),
        en("No maker has seen the new note. Review again."),
      ],
      sendNow: sentNowResult(),
    }[review.action ?? operation];
    const copy = review.result ?? resultCopy;
    const proving = review.proof || operation !== "deposit";
    const control = proving ? new SubmissionControl(setSubmission) : undefined;
    if (control) {
      proofControl.current = {
        control,
        method: review.submissionMethod ?? "wallet",
      };
      control.beginProof();
    }
    // A private action (not an order, a maker trade or a deposit) shows its steps from here: its
    // proof, the relayer or the wallet, the chain and, for a payment to an address, delivery.
    const followed = proving && !review.publish && !review.rfq;
    setActionProgress(
      followed
        ? startActionProgress({
            method: review.submissionMethod ?? "wallet",
            chainId: config.chainId,
            delivery: Boolean(review.paymentRecipient),
            relayerUrl: config.relayerUrl,
          })
        : undefined,
    );
    setExecutingReview(true);
    void run(
      async () => {
        // A proof made early for another review lets go of the wallet first; this review's own
        // is adopted or dropped where it would be used (an order's `earlyProof`).
        await optimistic.current.release(review);
        let result: unknown;
        try {
          result = await submit();
        } catch (failure) {
          // A cancelled proof is no failure; anything else stops the step it reached.
          if (!control?.signal.aborted && readActionProgress()) {
            stopped = true;
            updateActionProgress((progress) =>
              failAction(progress, errorText(failure)),
            );
          }
          throw failure;
        }
        if (next) {
          continuing = true;
          return;
        }
        const hash =
          result &&
          typeof result === "object" &&
          "hash" in result &&
          typeof result.hash === "string"
            ? result.hash
            : undefined;
        /** Queued for the relayer's batch: not on chain yet, so nothing is confirmed or delivered. */
        const queued =
          result && typeof result === "object" && "batch" in result
            ? (result.batch as BatchSlotQueued | undefined)
            : undefined;
        // A batch can have a different fee and therefore a different MAX payout.
        const queuedAmount =
          queued &&
          result &&
          typeof result === "object" &&
          "display" in result &&
          typeof result.display === "string"
            ? result.display
            : undefined;
        // The account's sync saw it in the pool. A payment to an address is then delivered: the
        // memo store must hold its message for the recipient's account to find it. One the funding
        // wallet sent while the store couldn't be reached went out without it.
        const sentUndelivered =
          result &&
          typeof result === "object" &&
          "undelivered" in result &&
          result.undelivered === true;
        const undelivered =
          !queued &&
          ((await confirmAction(() => memoStoreFor(config), hash)) ===
            "missing" ||
            sentUndelivered)
            ? UNDELIVERED
            : undefined;
        const received =
          result &&
          typeof result === "object" &&
          "received" in result &&
          typeof result.received === "string"
            ? result.received
            : undefined;
        const trade =
          result &&
          typeof result === "object" &&
          "trade" in result &&
          typeof result.trade === "string"
            ? result.trade
            : undefined;
        const balancePending =
          result &&
          typeof result === "object" &&
          "balancePending" in result &&
          result.balancePending === true;
        const shared =
          result &&
          typeof result === "object" &&
          "link" in result &&
          typeof result.link === "string"
            ? result.link
            : undefined;
        const sharedFile =
          result && typeof result === "object" && "paymentFile" in result
            ? (result.paymentFile as PaymentFileDownload)
            : undefined;
        let notice: string | undefined;
        const destination = review.paymentRecipient?.address;
        if (
          !limitOrder &&
          (!review.action ||
            review.action === "direct" ||
            review.action === "link")
        ) {
          const kind: Activity["kind"] =
            operation === "order"
              ? "swap"
              : operation === "convert"
                ? "combine"
                : operation;
          const named =
            result &&
            typeof result === "object" &&
            "activityId" in result &&
            typeof result.activityId === "string"
              ? result.activityId
              : undefined;
          const id = hash || named || crypto.randomUUID();
          const entryAmount =
            result && typeof result === "object" && "entryAmount" in result
              ? (result.entryAmount as bigint | undefined)
              : undefined;
          const entry = {
            kind,
            token: review.symbol,
            amount: (
              entryAmount ??
              review.convertedAssets ??
              parseUnits(
                amount,
                operation === "deposit" ||
                  operation === "order" ||
                  (operation === "send" && assetTransferAmount)
                  ? selected.decimals
                  : shareDecimals,
              )
            ).toString(),
            detail:
              queuedAmount ||
              (operation === "withdraw" && received) ||
              review.amount,
            ...(destination ? { recipient: destination } : {}),
          };
          // A batched one is recorded once it settles: until then it waits in Activity.
          if (queued)
            await queueBatch(queued, {
              title:
                review.action === "link"
                  ? en("Payment link")
                  : review.action === "direct"
                    ? en("Direct payment")
                    : kind === "withdraw"
                      ? en("Withdrawal")
                      : en("Private transfer"),
              amount: entry.detail,
              token: review.symbol,
              entry: { ...entry, ...(named ? { id: named } : {}) },
            });
          else if (!session.vault.activity.some((item) => item.id === id)) {
            session.vault.activity.unshift({
              id,
              ...entry,
              timestamp: Date.now(),
              txHash: hash ?? "",
              // A swap keeps what it bought, and a market swap the order it placed: its status
              // and fill are that order's (`activity-swaps.ts`).
              ...(kind === "swap" && review.receive
                ? { swapTo: review.receive.symbol }
                : {}),
              ...(kind === "swap" && review.rfq
                ? { swapRoute: "rfq", received, ...(trade ? { trade } : {}) }
                : {}),
              ...(kind === "swap" && !review.rfq && typeof result === "string"
                ? { intent: result }
                : {}),
            });
            try {
              await saveVault(session);
            } catch {
              notice = en(
                "The activity entry could not be saved on this device.",
              );
            }
          }
        }
        if (
          destination &&
          recipientName &&
          recipientName !== review.paymentRecipient?.name
        ) {
          try {
            await saveRecipientContact(destination, recipientName);
          } catch {
            notice = notice
              ? en(
                  "The activity entry and recipient name could not be saved on this device.",
                )
              : en("The recipient name could not be saved on this device.");
          }
        }
        // A swap's route can change on confirmation (maker or public market).
        const outcome =
          result &&
          typeof result === "object" &&
          "result" in result &&
          Array.isArray(result.result)
            ? (result.result as [string, string, string])
            : queued
              ? batchQueuedResult(batchUntil(Number(queued.deadline)))
              : copy;
        // A batched payment's link or file works once it settles: news, not a warning.
        const note =
          queued && (shared || sharedFile) ? BATCH_LINK_NOTICE : undefined;
        // Pending batches and orders sound only on settlement. An RFQ is already settled.
        if (
          !queued &&
          !undelivered &&
          !control?.signal.aborted &&
          (operation !== "order" || review.rfq) &&
          review.action !== "refresh"
        ) {
          playPaymentSound();
        }
        if (operation === "deposit") setCelebratedAt(Date.now());
        setCompleted({
          title: outcome[0],
          amountLabel: received ? en("Received") : outcome[1],
          description: outcome[2],
          amount: received ?? queuedAmount ?? review.amount,
          explorer: hash
            ? transactionExplorerUrl(config.chainId, hash)
            : undefined,
          // A market swap: its steps until it fills or expires, not a receipt.
          swap: showMarketSwap(result, review),
          paymentLink: shared,
          paymentFile: sharedFile,
          // A payment that may not arrive by itself says so first.
          notice: undelivered ?? notice,
          note,
          // A batched action's receipt stays: it says where to follow it.
          autoCloseMs:
            shared ||
            sharedFile ||
            undelivered ||
            notice ||
            queued ||
            outcome === DEFERRED_RESULT ||
            balancePending
              ? 0
              : undefined,
        });
      },
      true,
      review.publish
        ? review.title === "Review limit order"
          ? en("Placing limit order")
          : en("Placing swap")
        : proving
          ? en("Processing transaction")
          : en("Shielding funds"),
    ).finally(() => {
      proofControl.current = undefined;
      setSubmission(undefined);
      setExecutingReview(false);
      setOrderStep(undefined);
      // A failed deposit keeps its stages beside the error, as a failed action keeps its steps.
      setDepositTracker((tracker) => (tracker?.failed ? tracker : undefined));
      if (!stopped) setActionProgress(undefined);
      if (continuing && next) {
        setReview(undefined);
        prepareReview(next);
      }
    });
  }
  /** Records a payment to this account from its file or link: what it was, and its amount. */
  async function importPaymentFile(payment: SealPaymentFile): Promise<{
    kind: "direct" | "transfer";
    asset?: bigint;
    value?: bigint;
    onChain: boolean;
  }> {
    // A payment is claimed on the network it was sent on, with the same account.
    if (payment.chainId !== config.chainId) {
      const network =
        (
          { 1: "Ethereum", 11155111: "Sepolia", 8453: "Base" } as Record<
            number,
            string
          >
        )[payment.chainId] ?? `chain ${payment.chainId}`;
      throw new Error(
        `This payment was sent on ${network}. Switch to ${network} with the same account to claim it.`,
      );
    }
    if (!wallet) throw new Error("Open your account to import this payment.");
    // The owner collects this one: it chimes here, so the sync that finds it stays quiet.
    const vault = session?.vault;
    const commitment = BigInt(payment.commitment);
    const marked = vault && markPaymentsSeen(vault, [commitment]);
    let onChain: boolean;
    try {
      ({ onChain } = await wallet.importPayment(payment));
    } catch (failure) {
      if (marked) unmarkPaymentSeen(vault, commitment);
      throw failure;
    }
    if (marked && session) await saveVault(session).catch(() => {});
    return {
      kind: payment.kind === "direct" ? "direct" : "transfer",
      onChain,
      asset: BigInt(payment.position),
      value: BigInt(payment.shares),
    };
  }
  function selectOperation(next: Operation) {
    setOperation(next);
    setAssetTransferAmount(false);
    setWithdrawAll(undefined);
    setSendAuto(false);
    setUnwrapWeth(Boolean(config.walletDeployment?.eth));
    setConvertAll(false);
    setAmount("");
    setRecipient("");
    setReview(undefined);
  }
  function chooseConversionDestination(position: PoolPosition) {
    const next = positions.find(
      (candidate) =>
        candidate.id !== position.id &&
        candidate.underlying === position.underlying,
    );
    if (next) setDestination(next.id);
  }
  // The header and both Overview deposit actions share the Shield form.
  function goToDeposit() {
    showDeposit(() => navigate("shield"));
  }
  function navigate(next: Page, requestedSwap?: typeof lastSwap) {
    if (busy && !busyNavigable) return;
    if (page === "swap" && next === page && !requestedSwap) return;
    setActionDialog(undefined);
    setPage(next);
    setError("");
    // A sync running meanwhile keeps its own status line.
    if (!busy) setMessage("");
    // Preserve edits, never an old quote, across the funding trip. A review
    // stays with Swap until you come back or start another operation.
    const pendingSwap = panelPage === "swap" && (review || completed);
    if (
      page === "swap" &&
      (next === "shield" || pendingSwap) &&
      ticketInputs.current
    ) {
      setFundingDraft({
        sell: source,
        buy: destination,
        amount,
        inputs: ticketInputs.current,
      });
    } else if (
      !pendingSwap &&
      (requestedSwap || (next !== "swap" && next !== "shield"))
    ) {
      setFundingDraft(undefined);
    }
    if (pendingSwap) return;
    if (next === "swap") {
      if (requestedSwap) setLastSwap(requestedSwap);
      const pair = requestedSwap ?? fundingDraft ?? lastSwap ?? swapPositions();
      setSource(pair.sell);
      setDestination(pair.buy);
    }
    selectOperation(
      next === "swap" ? "order" : next === "notes" ? "send" : "deposit",
    );
    if (next === "swap" && !requestedSwap && fundingDraft)
      setAmount(fundingDraft.amount);
  }
  /** A public close paid this wallet. Reuse the normal deposit confirmation,
   * recovery-file and address checks for the exact proceeds. */
  function depositProceeds(token: string, value: string) {
    const idle = positions.find((p) => p.symbol === token && p.mode === "idle");
    if (!idle) return;
    if (!access.session) {
      pendingProceeds.current = {
        token,
        amount: value,
        owner: connection?.address,
      };
      openAction("deposit");
      return;
    }
    openAction("deposit");
    setSource(idle.id);
    setAmount(value);
    setAutoReview(true);
  }
  function openAction(action: FundsAction | "receive" | "address" | "request") {
    // An account comes first: create one, or open the one saved here, and the deposit follows.
    if (
      action === "deposit" &&
      !access.session &&
      access.state !== "opening-local"
    ) {
      depositAfterAccount.current = access.accounts.length
        ? "unlock"
        : "create";
      if (access.accounts.length > 0) unlock();
      else setAccountPanel("create");
      return;
    }
    // Deposits earn by default: an idle selection moves to the same asset's
    // Aave position. The deposit form keeps Idle one click away. A functional
    // update so a position chosen just before this call is respected.
    if (action === "deposit")
      setSource((current) => {
        const chosen = positions.find((p) => p.id === current);
        if (chosen?.mode !== "idle") return current;
        return (
          positions.find(
            (p) => p.underlying === chosen.underlying && p.mode === "aave",
          )?.id ?? current
        );
      });
    selectOperation(
      action === "receive" || action === "address" || action === "request"
        ? "send"
        : action,
    );
    setCompleted(undefined);
    setReceivedFile(undefined);
    setActionDialog(action);
  }
  /**
   * Open a transfer, with a payment file's text or a payment link: a link opens as it does from
   * the address bar, its claim in the claim panel.
   */
  function receivePayment(text: string) {
    setActionDialog("receive");
    const hash = paymentLinkFragment(text);
    if (hash) {
      if (openPaymentLink(hash) && hash.startsWith("#claim="))
        setActionDialog(undefined);
      return;
    }
    if (working.current) {
      setError(
        en(
          "Another action is still running. Import the payment again once it finishes.",
        ),
      );
      return;
    }
    void run(
      async () => {
        // An earlier stack's file is refused with its own message (`seal-errors.ts`).
        const { onChain } = await importPaymentFile(readPaymentText(text).file);
        if (onChain) playPaymentSound();
        else
          setCollectNotice(
            en("Payment file saved. Waiting for network confirmation."),
          );
        navigate("notes");
      },
      true,
      en("Importing payment"),
    );
  }
  /** Payment files only; account files are restored from the account dock. */
  function receivePaymentFile(file: File) {
    if (file.size > 16384) setError("This file is too large.");
    else
      void file
        .text()
        .then(receivePayment, (failure) => setError(errorText(failure)));
  }
  // A payment link opens the account it is for (unlocking it if needed), then imports once the
  // account is idle: an action already running goes first.
  useEffect(() => {
    if (!linkedPayment) return;
    if (!access.session?.vault.access) {
      if (access.state === "locked" && !askedUnlockForPayment.current) {
        askedUnlockForPayment.current = true;
        setAccountPanel("open");
      }
      return;
    }
    if (!wallet || busy || working.current) return;
    const text = linkedPayment;
    setLinkedPayment(undefined);
    try {
      sessionStorage.removeItem(PAYMENT_LINK_KEY);
    } catch {
      /* Nothing was kept. */
    }
    void receiveLinked(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedPayment, wallet, busy, access.session, access.state]);
  /**
   * A payment link a sender sent: a direct payment is in the balance at once; a transfer waits in
   * Transfers for its claim.
   */
  async function receiveLinked(text: string) {
    let imported = false;
    await run(
      async () => {
        const { kind, asset, value, onChain } = await importPaymentFile(
          readPaymentText(text).file,
        );
        imported = true;
        navigate("notes");
        if (!onChain) {
          setCollectNotice(
            en("Payment file saved. Waiting for network confirmation."),
          );
          return;
        }
        playPaymentSound();
        setCompleted({
          title: en("Payment received"),
          amountLabel: kind === "direct" ? en("Received") : en("To claim"),
          amount:
            asset !== undefined && value !== undefined
              ? noteAmount(asset, value)
              : "",
          description:
            kind === "direct"
              ? en("It’s in your balance now. It’s final: nothing to claim.")
              : en(
                  "Claim it to add it to your balance: tap Claim on it in Transfers. Unclaimed after 7 days, the sender can take it back.",
                ),
        });
      },
      true,
      en("Importing payment"),
    );
    return imported;
  }
  async function disconnect() {
    ++walletSelection.current;
    setWalletConnecting(false);
    setWalletDisconnected(true);
    forgetWallet();
    setConnection(undefined);
    await connection?.disconnect?.().catch(() => {});
  }
  const retrySavedAccess = () => {
    void run(
      async () => {
        setDismissedAccessError("");
        setMessage(en("Opening your encrypted account on this device…"));
        // This tab's unlock timed out: the password opens it here, and only then moves it.
        if ((await access.openHere()) === "password") setAccountPanel("open");
      },
      false,
      en("Opening account"),
      { navigable: true },
    );
  };
  const unlock = () => {
    if (access.session) {
      const next = access.session;
      void run(() => syncAccount(next), false, undefined, {
        navigable: true,
      });
    } else if (
      access.state === "storage-error" ||
      access.state === "in-use-elsewhere"
    ) {
      retrySavedAccess();
    }
    // The SEAL app with only its own copies left (its web storage was cleared): the restore
    // steps read them.
    else if (appShell && !savedCount && appCopies) setAccountPanel("restore");
    else setAccountPanel("open");
  };
  const accountBusy = busy || syncing || access.state === "opening-local";
  // Reuse the account handoff guard for a deployment change, including Back.
  // Background reads can be dropped, proving, signing and vault saves cannot.
  useEffect(
    () => guardSwitch?.(() => !busy && !walletConnecting && access.canSwitch()),
    [guardSwitch, busy, walletConnecting, access.canSwitch],
  );
  const accountNeeded = (title: string, description: string) => (
    <section className="panel position-panel position-locked">
      <span className="action-icon">
        <LockKeyhole size={21} />
      </span>
      <div>
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      <button
        className="button primary"
        onClick={unlock}
        disabled={accountBusy}
      >
        {t("Open account")}
      </button>
    </section>
  );
  const walletButton = connection ? (
    <ConnectedWalletButton
      wallet={{ ...connection, kind: "injected" }}
      chain=""
      saved={appShell && connection.providerId?.startsWith("app:")}
      busy={busy}
      disconnect={disconnect}
      networkSwitch={
        walletNetworkSwitch?.pending ||
        (walletBalanceStatus !== "ready" &&
          (walletBalanceStatus !== "loading" || walletNetworkSwitch?.message))
          ? walletNetworkSwitch
          : undefined
      }
    />
  ) : (
    <ConnectWalletButton
      onClick={() => connectWallet()}
      reconnect={
        appShell ? !!walletSession && appWallets.length > 0 : walletDisconnected
      }
      disabled={busy && !walletConnecting}
      connecting={walletConnecting}
      choosing={choosingWallet}
      wallets={injectedWallets}
      choose={(wallet) => connectWallet(wallet)}
      dismiss={() => setChoosingWallet(false)}
    />
  );
  /** Every action is sent by the funding wallet: none waits on a relayer's result. */
  const pendingActions = false;
  // Keep the last valuation in the account file before closing the session.
  const lockAccount = () =>
    void valuationMemory.flush().finally(() => access.lock());
  /** Settings → Look for missing payments: every log from the deployment and every memo again. */
  const findMissingPayments =
    wallet && session && !session.locked
      ? () => {
          const task = (async () => {
            const view = await wallet.rebuild();
            await showBalances(wallet, session, view);
          })();
          // Actions and background syncs wait for it, as for any sync.
          pendingSync.current = task;
          void task
            .catch(() => {})
            .finally(() => {
              if (pendingSync.current === task) pendingSync.current = undefined;
            });
          return task;
        }
      : undefined;
  const accountSettings = (
    <AccountSecuritySettings
      session={access.session}
      hasAccounts={access.accounts.length > 0}
      openPanel={setAccountPanel}
      lock={lockAccount}
      findMissing={findMissingPayments}
      disabled={busy}
    />
  );
  /** Payments sent to an address, and links, as this account's wallet keeps them. */
  const outgoing = (wallet?.outgoing ?? []).filter(
    (payment) => payment.kind === "pending",
  );
  const sentLinks = (wallet?.outgoing ?? []).filter(
    (payment) => payment.kind === "link",
  );
  /** Where a sent link stands, as the Transfers list says it. */
  const linkState = (payment: (typeof sentLinks)[number]) => {
    const state = wallet?.paymentStates.get(payment.commitment);
    if (state === "reclaimed") return "taken-back" as const;
    if (state === "consumed" || state === "spent_without_event")
      return "claimed" as const;
    if (state === "reclaimable") return "reclaimable" as const;
    if (!state || state === "prepared") return "sending" as const;
    return Date.now() >= (payment.expiresAt ?? Infinity)
      ? ("expired" as const)
      : ("unclaimed" as const);
  };
  /** "25 USDC" for a note's shares, valued at this account's rate. */
  const noteAmount = (asset: bigint, value: bigint) => {
    const position = positions.find((p) => BigInt(p.id) === asset);
    if (!position) return en("Private payment");
    if (hidden) return "••••";
    return positionSharesText(
      position,
      value,
      shareRateOf(position, balances[position.id]),
      "nearest",
    );
  };
  const symbolOf = (asset: bigint) =>
    positions.find((p) => BigInt(p.id) === asset)?.symbol as
      | TokenSymbol
      | undefined;
  /**
   * The payment's link again, to send them: for one the relayer may not have delivered. Built
   * from the saved payment, so the copy stays in the tap (Safari refuses one after a wait).
   */
  const savedPaymentFile = (commitment: bigint, direct = false) =>
    direct
      ? wallet?.directs.find((p) => p.commitment === commitment)?.file
      : wallet?.outgoing.find((p) => p.commitment === commitment)?.file;
  const sentPaymentLink = (commitment: bigint, direct = false) => {
    const file = savedPaymentFile(commitment, direct);
    const link = (() => {
      try {
        return file && paymentLinkUrl(file);
      } catch {
        return undefined;
      }
    })();
    return (
      link && (
        <CopyButton
          text={link}
          label={t("Copy link")}
          className="button secondary small-button"
        />
      )
    );
  };
  /** An address payment can be shared again from its history. A bearer link keeps its expiry. */
  const sharePayment = (commitment: bigint, direct = false) => {
    const file = savedPaymentFile(commitment, direct);
    if (!file) return;
    return (
      <>
        {sentPaymentLink(commitment, direct)}
        {file.kind !== "link" && (
          <PaymentFileButton file={paymentFileDownload(file)} compact />
        )}
      </>
    );
  };
  /** Sent payments still in flight: claimed or reclaimed ones are in Activity, not here. */
  const openPayments = outgoing.flatMap((payment, index) => {
    const state = wallet?.paymentStates.get(payment.commitment) ?? "prepared";
    return ["consumed", "reclaimed", "spent_without_event"].includes(state)
      ? []
      : [{ payment, index, state }];
  });
  const sentPaymentRows: SentPaymentRow[] = openPayments.map(
    ({ payment, index, state }) => {
      const detail = outgoingDetails.get(payment.commitment);
      const to =
        detail &&
        knownRecipient(known, { spendKeyHash: detail.recipientKeyHash });
      // Nothing to pass on until the payment is confirmed.
      const confirmed = state !== "prepared";
      return {
        commitment: payment.commitment,
        number: index + 1,
        // Hidden balances hide the asset too, not just the amount.
        symbol: detail && !hidden ? symbolOf(detail.asset) : undefined,
        amount: detail && say(noteAmount(detail.asset, detail.value)),
        recipient: to,
        status:
          state === "prepared"
            ? t("Awaiting confirmation")
            : state === "reclaimable"
              ? t("Ready to reclaim")
              : t("Awaiting recipient"),
        tone: state === "reclaimable" ? "wait" : "soon",
        onReclaim:
          state === "reclaimable"
            ? () => reclaimPayment(payment.commitment, detail)
            : undefined,
        copyLink: confirmed
          ? sentPaymentLink(payment.commitment) || undefined
          : undefined,
        onDownload: confirmed
          ? () =>
              void run(
                async () => {
                  const file = await wallet!.exportPayment(payment.commitment);
                  if (file.kind !== "link")
                    return sharePaymentFile(paymentFileDownload(file));
                  await downloadText(
                    datedDownloadName(
                      "transfer",
                      `Payment ${index + 1}`,
                      Date.now(),
                      "json",
                    ),
                    paymentFileText(file),
                  );
                },
                false,
                en("Preparing payment file"),
              )
          : undefined,
      };
    },
  );
  const sentPayments = !!wallet && sentPaymentRows.length > 0 && (
    <SentPaymentsTable
      rows={sentPaymentRows}
      disabled={busy}
      note={
        automaticDelivery
          ? t(
              "Delivered automatically through the relayer. If it can’t reach your recipient, send them the link or the file.",
            )
          : t(
              "Send each recipient their payment’s link or file. They open it in SEAL to claim it.",
            )
      }
    />
  );
  /**
   * Received reclaimable payments, collected on their own after a random wait (auto-collect.ts):
   * one claim per payment, through the relayer as Collect does, never while another action runs
   * or is under review.
   */
  const autoCollectSetting = useAutoCollectPreference();
  const [collectNotice, setCollectNotice] = useState<string>();
  useEffect(() => {
    if (!collectNotice) return;
    const timer = setTimeout(() => setCollectNotice(undefined), 8_000);
    return () => clearTimeout(timer);
  }, [collectNotice]);
  const claimFees = useRef(new Map<string, { fee: bigint; at: number }>());
  /**
   * Claims one received payment into the main balance: the one claim path of Collect, Collect now
   * and auto-collect. Its planned collection, if any, is over.
   */
  const claimReceived = async (
    payment: AccountNote,
    relay?: PositionActionRelay,
    signer?: Awaited<ReturnType<typeof spendSigner>>,
  ) => {
    if (!wallet || !session) throw new Error("Not open.");
    // By its nullifier: another leaf can hold the same commitment.
    const out = await wallet.claim(
      signer,
      payment.proof.leaf,
      relay,
      payment.nf,
    );
    markPaymentsSeen(session.vault, [payment.proof.leaf]);
    if (session.vault.autoCollect?.[payment.nf])
      session.vault.autoCollect = collected(
        session.vault.autoCollect,
        payment.nf,
      );
    return out;
  };
  const autoCollect = useAutoCollect(
    {
      read: () =>
        (session && !session.locked && session.vault.autoCollect) || {},
      write: (schedule) => {
        if (!session || session.locked) return;
        session.vault.autoCollect = schedule;
        void saveVault(session).catch(() => {});
      },
      pending: () =>
        (wallet?.claimable ?? [])
          .filter((n) => n.source === "received")
          .map((n) => ({ nf: n.nf, value: n.note.value, note: n })),
      enabled: () =>
        autoCollectSetting.enabled && !!wallet && !!session && !session.locked,
      ready: () =>
        !working.current &&
        !shownReview.current &&
        !pendingSync.current &&
        relaySpends &&
        !relayerDown &&
        !document.hidden,
      // One quote per position a minute: payments of one asset share a claim fee, which prices
      // the inline commit when the payment is newer than every committed root.
      quote: async ({ note }) => {
        const at = positionOf(note.note.asset);
        if (!at || !wallet) throw new Error("This payment can’t be read.");
        const fresh = wallet.claimCommitsRoot(note);
        const key = at + ":" + String(fresh);
        const known = claimFees.current.get(key);
        if (known && Date.now() - known.at < 60_000) return known.fee;
        const relay = await spendRelay("transfer", at, fresh);
        const fee = relay?.fee?.shares;
        if (fee === undefined) throw new Error("No claim quote.");
        claimFees.current.set(key, { fee, at: Date.now() });
        return fee;
      },
      collect: async ({ note }) => {
        const position = positions.find(
          (p) => BigInt(p.id) === note.note.asset,
        );
        if (!position || !wallet || !session) throw new Error("Not open.");
        const relay = await spendRelay(
          "transfer",
          position.id,
          wallet.claimCommitsRoot(note),
        );
        if (!relay) throw new RelayerUnreachableError();
        // The fee this claim pays, checked once more against the 25-fee threshold.
        const fee = relay.fee?.shares;
        if (fee !== undefined && !worthCollecting(note.note.value, fee))
          throw new PaymentTooSmall();
        setProofs([]);
        setActionProgress(
          startActionProgress({
            method: "relayer",
            chainId: config.chainId,
            delivery: false,
            relayerUrl: config.relayerUrl,
          }),
        );
        try {
          const out = await claimReceived(note, relay);
          const hash = out.transactionHash;
          const id = collectRowId(note);
          if (!session.vault.activity.some((item) => item.id === id))
            session.vault.activity.unshift({
              id,
              kind: "receive",
              token: position.symbol as TokenSymbol,
              amount: note.note.value.toString(),
              detail: positionSharesText(
                position,
                note.note.value,
                shareRateOf(position, balances[position.id]),
                "nearest",
              ),
              timestamp: Date.now(),
              txHash: hash ?? "",
            });
          await saveVault(session).catch(() => {});
          await showBalances(wallet, session).catch(() => {});
          return hash;
        } finally {
          setActionProgress(undefined);
          setProofs([]);
        }
      },
      stillPending: async ({ nf }) => {
        if (!wallet) return false;
        await wallet.sync();
        return wallet.claimable.some((n) => n.nf === nf);
      },
      waits: collectWaits,
      now: Date.now,
      changed: () => {},
      collected: ({ note }) => {
        playPaymentSound();
        setCollectNotice(
          en`Payment collected: ${noteAmount(note.note.asset, note.note.value)} is in your balance.`,
        );
      },
      gone: () =>
        setCollectNotice(
          en(
            "A received payment was collected elsewhere or taken back by its sender.",
          ),
        ),
    },
    wallet,
    accountSyncedAt,
  );
  /** Where a received payment's collection stands, for its row in Your transfers. */
  const collectDetail = (nf: string): string | undefined =>
    autoCollectSetting.enabled && session && !session.locked
      ? collectStatusText(
          session.vault.autoCollect?.[nf],
          autoCollect.running === nf,
          Date.now(),
        )
      : undefined;

  const transferRows: TransferRow[] = [
    ...(wallet?.claimable ?? []).map((n) => {
      const position = positions.find((p) => BigInt(p.id) === n.note.asset)!;
      return {
        // Its note: two payments can share a commitment.
        id: n.nf,
        symbol: position.symbol as TokenSymbol,
        amount: say(noteAmount(n.note.asset, n.note.value)),
        direction: "incoming" as const,
        counterparty:
          position.mode === "idle"
            ? t("Received · in your idle balance")
            : t("Received · in your Aave balance"),
        status: "available" as const,
        detail: collectDetail(n.nf),
        // Collected at once, whatever its plan: the review first, its root paid now if needed.
        actions: autoCollect.running !== n.nf && (
          <button
            type="button"
            className="button primary small-button"
            disabled={busy}
            onClick={() => collectNow(n)}
          >
            {t("Collect now")}
          </button>
        ),
      };
    }),
    ...outgoing
      .map((payment, index) => ({ payment, index }))
      .map(({ payment, index }) => {
        const state =
          wallet!.paymentStates.get(payment.commitment) ?? "prepared";
        const status: TransferStatus = (
          {
            prepared: "confirming",
            pending: "awaiting",
            consumed: "claimed",
            reclaimed: "reclaimed",
            reclaimable: "reclaimable",
            spent_without_event: "spent",
          } as const
        )[state];
        const detail = outgoingDetails.get(payment.commitment);
        const to =
          detail &&
          knownRecipient(known, { spendKeyHash: detail.recipientKeyHash });
        return {
          id: payment.commitment.toString(),
          symbol: detail && symbolOf(detail.asset),
          amount: detail
            ? say(noteAmount(detail.asset, detail.value))
            : t("Private payment {number}", { number: index + 1 }),
          direction: "outgoing" as const,
          address: to?.address,
          counterparty: to
            ? t("Reclaimable · {name}", { name: to.name })
            : t("Reclaimable · sent to a SEAL address"),
          status,
          detail:
            state === "pending"
              ? t(
                  "If unclaimed, you can take it back 7 days after the pool first includes it in a committed root.",
                )
              : undefined,
          actions: (
            <>
              {state === "reclaimable" && (
                <button
                  className="button primary small-button"
                  disabled={busy}
                  onClick={() => reclaimPayment(payment.commitment, detail)}
                >
                  {t("Reclaim")}
                </button>
              )}
              {(state === "pending" || state === "reclaimable") &&
                sharePayment(payment.commitment)}
            </>
          ),
        };
      }),
    ...sentLinks.map((payment) => {
      const state = linkState(payment);
      const status: TransferStatus = (
        {
          sending: "confirming",
          unclaimed: "unclaimed",
          expired: "expired",
          reclaimable: "reclaimable",
          claimed: "claimed",
          "taken-back": "cancelled",
        } as const
      )[state];
      const live =
        state === "unclaimed" || state === "expired" || state === "reclaimable";
      return {
        id: `link:${payment.commitment}`,
        symbol: symbolOf(payment.asset),
        amount: say(noteAmount(payment.asset, payment.value)),
        direction: "outgoing" as const,
        counterparty: t("Payment link · whoever opens it"),
        status,
        detail:
          state === "unclaimed" && payment.expiresAt
            ? t("Works until {date}", {
                date: new Date(payment.expiresAt).toLocaleDateString(
                  dateLocale(),
                ),
              })
            : undefined,
        actions: live && (
          <>
            {state === "unclaimed" && (
              <CopyButton
                text={paymentLinkUrl(payment.file, payment.expiresAt)}
                label={t("Copy link")}
                className="button secondary small-button"
              />
            )}
            <button
              className="button secondary small-button"
              disabled={busy}
              onClick={() =>
                state === "reclaimable"
                  ? reclaimPayment(payment.commitment, {
                      asset: payment.asset,
                      value: payment.value,
                    })
                  : cancelLink(payment.commitment)
              }
            >
              {state === "reclaimable" ? t("Reclaim") : t("Cancel link")}
            </button>
          </>
        ),
      };
    }),
    ...(wallet?.directs ?? []).map((sent) => {
      const to = knownRecipient(known, {
        spendKeyHash: sent.recipientPk ? BigInt(sent.recipientPk) : 0n,
      });
      return {
        id: sent.commitment.toString(),
        symbol: symbolOf(sent.note.asset),
        amount: say(noteAmount(sent.note.asset, sent.note.value)),
        direction: "outgoing" as const,
        address: to?.address,
        counterparty: to
          ? t("Direct · {name}", { name: to.name })
          : t("Direct · sent to a SEAL address"),
        status: (
          {
            final: "final",
            batch: "batch",
            sending: "confirming",
            unsent: "unsent",
          } as const
        )[sent.delivery],
        // Once final, only its file can fix a delivery that never arrived.
        actions:
          sent.delivery === "final" && sharePayment(sent.commitment, true),
      };
    }),
  ].reverse();
  /** The funding wallet sends every action and pays its gas (relayed sending: #573). */
  const relayDirect = false;
  const needsGas = () => {
    if (!relayDirect && !connection)
      throw relayerDown
        ? new RelayerUnreachableError()
        : new Error(
            "Connect a wallet to pay the network fee. The intent service isn’t available right now.",
          );
  };
  const relayFeeTerm = relayDirect
    ? {
        label: en("Relay fee"),
        value: en("Taken from the amount, quoted when you confirm"),
      }
    : { label: en("Network gas"), value: en("Paid in ETH by your wallet") };
  /**
   * Collecting, reclaiming, cancelling a link and combining go through the relayer when it serves
   * them: no wallet is needed, and nothing public links one to the notes. Each step is quoted as it
   * runs, its fee taken from the note it spends; without the relayer the wallet sends it.
   */
  const relaySpends = canRelaySend;
  const relayCombines = canRelayConsolidate;
  const spendRelay = async (
    operation: "transfer" | "consolidate",
    position: string,
    newRoot = false,
  ) =>
    wallet && (operation === "consolidate" ? relayCombines : relaySpends)
      ? fundsRelay(config, operation, position, wallet.chainTime, newRoot)
      : undefined;
  /** The relayer's transfer quote per position, asked at most every 25 s for the Swap ticket. */
  const swapFeeQuotes = useRef(
    new Map<
      string,
      { at: number; relay: Promise<PositionActionRelay | undefined> }
    >(),
  );
  /**
   * The split fee shown in the swap ticket. A swap without a split pays
   * no relay fee. An unavailable quote leaves the estimate unknown.
   */
  const swapRelayFee = async (
    id: string,
    assets: bigint,
  ): Promise<SwapRelayFee | undefined> => {
    const entry = balances[id];
    if (!wallet || !entry?.shares || !entry.assets) return undefined;
    const shares = (assets * entry.shares) / entry.assets;
    const notes = wallet.freeNotes(id);
    const split = splitsFirst(notes, shares, wallet.rfqExposedNotes(id), true);
    // A swap that holds its notes whole pays the relayer nothing: its fill commits the pool's
    // current root inline when they are newer than every committed root.
    if (!split) return { amount: 0n };
    const fee = (await splitQuote(id, shares, true))?.fee?.shares;
    if (fee === undefined) return undefined;
    return { amount: (fee * entry.assets + entry.shares - 1n) / entry.shares };
  };
  /** Only an estimate may reuse a quote. Review asks for a fresh one. */
  const splitQuote = async (id: string, shares: bigint, estimate = false) => {
    if (!wallet) return undefined;
    const quote = (newRoot: boolean) => {
      const key = id + ":" + String(newRoot);
      const cached = estimate && swapFeeQuotes.current.get(key);
      if (cached && Date.now() - cached.at <= 25_000) return cached.relay;
      const relay = spendRelay("transfer", id, newRoot).catch(() => undefined);
      if (estimate) swapFeeQuotes.current.set(key, { at: Date.now(), relay });
      return relay;
    };
    return quoteSplit(
      shares,
      (amount) => wallet.commitsRoot(id, amount),
      quote,
    );
  };
  /**
   * `relay`, quoted again with the inline commit priced in when spending `shares` of `position`
   * names the pool's current root (`commitsRoot`): the review then shows the fee that is paid.
   */
  const newRootRelay = async (
    relay: PositionActionRelay | undefined,
    position: string,
    shares: bigint,
  ) =>
    relay &&
    !relay.newRoot &&
    relay.requote &&
    wallet?.commitsRoot(position, shares)
      ? relay.requote(true)
      : relay;
  /**
   * The relayer's batch route for a relayed spend, where the deployment and its relayer offer it,
   * with every slot quoted now in one request (`batchRelays`), its default slot picked: the
   * relayer's default tier, the shortest wait. `newRoot`: the spend names the pool's current root,
   * so the slot may wait an hour at most. Undefined otherwise, or if it fails.
   */
  const batchGate = async (
    operation: "transfer" | "withdraw",
    position: string,
    newRoot = false,
  ) => {
    if (
      !wallet ||
      !batchRouteOffered(config) ||
      !(operation === "withdraw" ? canRelayWithdraw : relaySpends)
    )
      return undefined;
    try {
      const route = await batchRoute(config, operation);
      const windows = route && slotWindows(route.windows, newRoot);
      if (!route || !windows?.length) return undefined;
      const slots = await batchRelays(
        config,
        operation,
        position,
        wallet.chainTime,
        { newRoot, route },
      );
      const quoted = slots?.slot(route.defaultTier, windows[0]);
      return (
        slots &&
        quoted && { ...quoted, slots, route, operation, position, newRoot }
      );
    } catch {
      return undefined;
    }
  };
  type BatchGate = NonNullable<Awaited<ReturnType<typeof batchGate>>>;
  /**
   * `gate` for a spend of `shares` of its position: every slot quoted again with the inline
   * commit priced in, its default's wait an hour at most, when the spend names the pool's current
   * root (`commitsRoot`), as its direct quote is (`newRootRelay`).
   */
  const gateFor = async (gate: BatchGate | undefined, shares: bigint) => {
    if (!gate || gate.newRoot || !wallet?.commitsRoot(gate.position, shares))
      return gate;
    const slots = await batchRelays(
      config,
      gate.operation,
      gate.position,
      wallet.chainTime,
      { newRoot: true, route: gate.route },
    ).catch(() => undefined);
    const quoted = slots?.slot(gate.tier, FRESH_ROOT_BATCH_WINDOW);
    return slots && quoted && { ...gate, ...quoted, slots, newRoot: true };
  };
  /**
   * The review's "When it settles" (`SettlementOffer`) for a relayed spend, from its batch route
   * (`gate`): each slot from the gate's one batch answer, `slot` saying what it changes in the
   * review, its fee set against the direct one's `units`. Undefined when the default slot saves
   * nothing.
   * `chosen` is the slot picked, with its relay and what `slot` made of it, when one is.
   * `hold`: a spend of this account's own notes, whose slot says what it holds of the balance
   * until its batch settles (`slotHold`) from the shares each slot `spends`, beside `hold.note`
   * (the review's own).
   */
  const batchOffer = async <T,>({
    gate,
    direct,
    slot,
    now,
    hold,
  }: {
    gate: BatchGate | undefined;
    /** The immediate option, in English, named for the action: "Unshield now". */
    now?: string;
    direct: { fee: string; units: bigint; review: ChoiceReview };
    slot: (
      relay: PositionActionRelay,
      window: BatchWindow,
    ) => Promise<{
      fee: string;
      units: bigint;
      review: ChoiceReview;
      use: T;
      /** The shares the slot spends: the amount and, when its inputs pay it, its fee. */
      spends?: bigint;
    }>;
    hold?: {
      spend: HoldingSpend;
      position: string;
      note: string;
      /** Opens Send to several for the token: a single payment's review offers it. */
      several?: () => void;
    };
  }) => {
    if (!gate || !wallet) return undefined;
    const made = new Map<string, { relay: PositionActionRelay; use: T }>();
    const key = (tier: BatchTier, window: BatchWindow) => `${tier}:${window}`;
    const view = async (
      relay: PositionActionRelay,
      tier: BatchTier,
      window: BatchWindow,
    ): Promise<BatchQuoteView> => {
      const shown = await slot(relay, window);
      made.set(key(tier, window), { relay, use: shown.use });
      const holding =
        hold && shown.spends !== undefined
          ? await slotHolding(hold, shown.spends, Number(relay.deadline)).catch(
              () => undefined,
            )
          : undefined;
      return {
        tier,
        window,
        fee: shown.fee,
        saving: savingPercent(direct.units, shown.units),
        deadline: Number(relay.deadline),
        review: holding
          ? {
              ...shown.review,
              terms: [...(shown.review.terms ?? []), ...holding.terms],
              note: (
                <>
                  {say(hold!.note)} {say(holding.note)}
                  {hold!.several && (
                    <>
                      {" "}
                      {say(SEVERAL_HINT)}{" "}
                      <button
                        type="button"
                        className="text-button"
                        onClick={hold!.several}
                      >
                        {t("Send to several")}
                      </button>
                    </>
                  )}
                </>
              ),
            }
          : shown.review,
      };
    };
    const first = await view(gate.relay, gate.tier, gate.window).catch(
      () => undefined,
    );
    if (!first || first.saving <= 0) return undefined;
    let picked: BatchQuoteView | undefined;
    const offer: SettlementOffer = {
      direct: { fee: direct.fee, review: direct.review },
      now,
      tiers: gate.route.tiers,
      windows: gate.route.windows,
      defaultTier: gate.route.defaultTier,
      freshRoot: gate.newRoot,
      relayer: config,
      until: batchUntil,
      quote: quoteBook(async (tier, window) => {
        if (tier === gate.tier && window === gate.window) return first;
        const quoted = gate.slots.slot(tier, window);
        if (!quoted)
          throw new Error("The relayer doesn’t offer this batch tier or wait.");
        return view(quoted.relay, tier, window);
      }),
      onChange: (shown) => {
        picked = shown;
      },
    };
    return {
      offer,
      chosen: () =>
        picked ? made.get(key(picked.tier, picked.window)) : undefined,
    };
  };
  /**
   * What a batch slot spending `spends` shares of `hold.position` holds of the balance until its
   * batch settles or times out, by `deadline`: the free notes it takes (`pickInputs`, those under
   * a committed root first, as the proof picks them), their change, and what stays free, in the
   * token as the swap's review says an order's.
   */
  const slotHolding = async (
    hold: { spend: HoldingSpend; position: string },
    spends: bigint,
    deadline: number,
  ) => {
    const position = positions.find((p) => p.id === hold.position);
    if (!wallet || !position) return undefined;
    const free = wallet.freeNotes(hold.position);
    const sum = (notes: readonly { shares: bigint }[]) =>
      notes.reduce((total, n) => total + n.shares, 0n);
    const plan = spendNotes(free, spends);
    if (!plan) return undefined;
    const whole = plan.held;
    const totals = await vaultTotals(wallet, hold.position);
    const assets = (shares: bigint) =>
      shares > 0n ? convertToAssets(totals, shares, "floor") : 0n;
    return slotHold({
      spend: hold.spend,
      whole: assets(whole),
      change: assets(whole > spends ? whole - spends : 0n),
      free: assets(sum(free) - whole),
      until: batchUntil(deadline),
      text: (units, rounding) =>
        `${formatSwapAmount(units, position.decimals, position.symbol, rounding)} ${position.symbol}`,
    });
  };
  /** A batch slot's deadline (Unix seconds) as its wait says it: "3:12 PM". */
  const batchUntil = (deadline: number) =>
    new Date(deadline * 1000).toLocaleTimeString(dateLocale(), {
      hour: "numeric",
      minute: "2-digit",
    });
  /**
   * Keeps what this device shows of an action the relayer queued for its batch (`batchSlots`),
   * and the receipt that says it waits: it is never shown as complete before it settles. Its
   * activity entry, if it has one, is recorded once it settles.
   */
  const queueBatch = async (
    queued: BatchSlotQueued,
    label: Omit<BatchSlotLabel, "queuedAt" | "deadline">,
  ) => {
    if (session) {
      session.vault.batchSlots = {
        ...session.vault.batchSlots,
        [queued.inFlightId]: {
          ...label,
          queuedAt: Date.now(),
          deadline: Number(queued.deadline),
          ...(queued.tier ? { tier: queued.tier } : {}),
          ...(queued.window ? { window: queued.window } : {}),
        },
      };
      await saveVault(session).catch(() => {});
    }
    return {
      batch: queued,
      result: batchQueuedResult(batchUntil(Number(queued.deadline))),
    };
  };
  /** The batch route for payments, where it is offered: what "Send to several" sends on. */
  const [groupRoute, setGroupRoute] = useState<BatchRoute>();
  /**
   * "Send to several"'s batch answers (`batchRelays`) by position and root, each read for
   * `GROUP_QUOTES_MS`: one answer prices every tier and wait the panel shows. A send quotes again.
   */
  const groupQuotes = useRef(
    new Map<string, { at: number; slots: ReturnType<typeof batchRelays> }>(),
  );
  /** Counts each "Send to several" a payment's review opens, for the send card to follow. */
  const [severalAsked, setSeveralAsked] = useState(0);
  useEffect(() => {
    if (!session || !relaySpends || !batchRouteOffered(config)) {
      setGroupRoute(undefined);
      return;
    }
    let alive = true;
    void batchRoute(config, "transfer")
      .catch(() => undefined)
      .then((route) => {
        if (alive) setGroupRoute(route);
      });
    return () => {
      alive = false;
    };
  }, [session, relaySpends, config]);
  /**
   * "Send to several" (`GroupSend`) from `position`: direct payments, each its own batch slot with
   * its own notes, through the relayer. A queued one waits in Activity as one payment does, and
   * one sent now is recorded at once.
   */
  const groupHost = (
    symbol: TokenSymbol,
    position: string | undefined,
  ): GroupSendHost | undefined => {
    const from =
      positions.find((p) => p.id === position) ?? sourceFor(symbol, "0");
    if (!groupRoute || !wallet || !from) return undefined;
    const pos = from.id;
    const decimals = from.decimals;
    const feeOf = async (shares: bigint) => ({
      shares,
      text: `${reviewedAmount(await previewRedeem(wallet, pos, shares), decimals, symbol, "up")} ${symbol}`,
    });
    const shown = (amount: string) =>
      `${reviewedAmount(parseUnits(amount, decimals), decimals, symbol, "nearest")} ${symbol}`;
    const entryOf = (row: { to: string; amount: string }) => ({
      kind: "send" as const,
      token: symbol,
      amount: parseUnits(row.amount, decimals).toString(),
      detail: shown(row.amount),
      recipient: canonicalContactAddress(row.to, config.chainId),
    });
    const pay = (to: string) => {
      if (isSandboxAddress(to)) throw new Error(SANDBOX_ADDRESS_PROBLEM);
      return paymentAddress(parsePaymentAddress(to));
    };
    const record = async (
      hash: string,
      row: { to: string; amount: string },
    ) => {
      if (!session) return;
      session.vault.activity.unshift({
        id: hash || crypto.randomUUID(),
        ...entryOf(row),
        timestamp: Date.now(),
        txHash: hash,
      });
      await saveVault(session).catch(() => {});
    };
    return {
      symbol,
      tiers: groupRoute.tiers,
      windows: groupRoute.windows,
      defaultTier: groupRoute.defaultTier,
      relayer: config,
      known,
      validate: (to) =>
        contactAddressProblem(to, config.chainId) ?? sandboxAddressProblem(to),
      prepare: async (amounts) => {
        await wallet.sync();
        const shares = await Promise.all(
          amounts.map((amount) =>
            previewWithdraw(wallet, pos, parseUnits(amount, decimals)),
          ),
        );
        return { notes: wallet.freeNotes(pos), shares };
      },
      direct: async () =>
        feeOf(
          (await fundsRelay(config, "transfer", pos, wallet.chainTime)).fee
            ?.shares ?? 0n,
        ),
      quote: async (tier, window, fresh) => {
        const key = `${pos}:${fresh}`;
        let held = groupQuotes.current.get(key);
        if (!held || Date.now() - held.at > GROUP_QUOTES_MS) {
          const asked = {
            at: Date.now(),
            slots: batchRelays(config, "transfer", pos, wallet.chainTime, {
              newRoot: fresh,
              route: groupRoute,
            }),
          };
          // A failed answer is asked again next time.
          asked.slots.catch(() => {
            if (groupQuotes.current.get(key) === asked)
              groupQuotes.current.delete(key);
          });
          groupQuotes.current.set(key, asked);
          held = asked;
        }
        const slots = await held.slots;
        if (!slots) throw new Error("The relayer no longer batches this.");
        const quoted = slots.slot(
          tier,
          fresh ? FRESH_ROOT_BATCH_WINDOW : window,
        );
        if (!quoted)
          throw new Error("The relayer doesn’t offer this batch tier or wait.");
        return feeOf(quoted.relay.fee?.shares ?? 0n);
      },
      // Each payment holds off the auto-lock while it proves and the relayer takes it.
      send: (row, slot, tier, window) =>
        whileWorking(async () => {
          const to = pay(row.to);
          const quoted = await batchRelay(
            config,
            "transfer",
            pos,
            wallet.chainTime,
            {
              newRoot: slot.fresh,
              tier,
              window: slot.fresh ? FRESH_ROOT_BATCH_WINDOW : window,
              route: groupRoute,
            },
          );
          if (!quoted) throw new Error("The relayer no longer batches this.");
          const sent = await wallet.directSend(
            undefined,
            pos,
            row.shares,
            to,
            quoted.relay,
            slot.notes,
          );
          if (!sent.batch) {
            await record(sent.transactionHash ?? "", row);
            return { deadline: Number(quoted.relay.deadline) };
          }
          await queueBatch(sent.batch, {
            title: en("Direct payment"),
            amount: shown(row.amount),
            token: symbol,
            entry: entryOf(row),
          });
          return { deadline: Number(sent.batch.deadline) };
        }),
      sendNow: (row) =>
        whileWorking(async () => {
          const to = pay(row.to);
          // Quoted with the inline commit priced in when its notes need it: the SDK never asks
          // again for a costlier fee.
          const relay = await quoteSplit(
            row.shares,
            (amount) => wallet.commitsRoot(pos, amount),
            (newRoot) =>
              fundsRelay(config, "transfer", pos, wallet.chainTime, newRoot),
          );
          const sent = await wallet.directSend(
            undefined,
            pos,
            row.shares,
            to,
            relay,
          );
          playPaymentSound();
          await record(sent.transactionHash ?? "", row);
        }),
      until: batchUntil,
    };
  };
  /**
   * `shown` for a relayed spend (`batchable`) with its relay fee quoted now and shown: confirmed,
   * it proves with that quote, never one asked after the review. With "When it settles"
   * (`batchOffer`) when the batch route may take it and the relayer's default slot costs less
   * than its own transaction, each fee from a quote made now. A reclaim the relayer doesn't quote
   * is paid by the wallet; no other spend is confirmed without its fee. Otherwise `shown`.
   */
  const offerBatch = async (
    shown: NonNullable<typeof review>,
  ): Promise<NonNullable<typeof review>> => {
    const batchable = shown.batchable;
    if (!batchable || !shown.relayed || !shown.execute) return shown;
    const [direct, gate] = await Promise.all([
      spendRelay("transfer", batchable.position, batchable.newRoot).catch(
        (failure: unknown) => {
          if (batchable.payWithWallet) return undefined;
          throw failure;
        },
      ),
      batchGate("transfer", batchable.position, batchable.newRoot),
    ]);
    const directFee = direct?.fee?.shares;
    if (!direct || directFee === undefined) {
      if (!batchable.payWithWallet)
        throw new Error(
          "The intent service didn’t quote a fee for this. Try again in a moment.",
        );
      spendNeedsGas(false);
      return {
        ...shown,
        submissionMethod: "wallet",
        relayed: false,
        terms: [spendTerm(false)],
        batchable: undefined,
        execute: batchable.payWithWallet,
      };
    }
    const position = positions.find((p) => p.id === batchable.position);
    const feeText = (shares: bigint) =>
      (position &&
        positionSharesText(position, shares, balances[position.id], "up")) ??
      shares.toString();
    // The fee shown is the fee paid: the direct route proves with this quote.
    shown = {
      ...shown,
      terms: [{ label: en("Relay fee"), value: feeText(directFee) }],
      execute: () => batchable.execute(direct),
    };
    const batched = await batchOffer({
      gate,
      now: batchable.now,
      direct: {
        fee: feeText(directFee),
        units: directFee,
        review: { terms: shown.terms },
      },
      slot: async (relay, window) => {
        const fee = relay.fee?.shares ?? 0n;
        return {
          fee: feeText(fee),
          units: fee,
          review: {
            terms: [
              { label: en("Relay fee"), value: feeText(fee) },
              batchTerm(window),
            ],
          },
          use: undefined,
        };
      },
    });
    if (!batched) return shown;
    const direct_ = shown.execute!;
    return {
      ...shown,
      settlement: batched.offer,
      execute: () => {
        const slot = batched.chosen();
        return slot ? batchable.execute(slot.relay) : direct_();
      },
    };
  };
  /**
   * A batched action settled: its activity entry, kept until now (`queueBatch`), is recorded with
   * the batch's transaction, and its payment's message delivered, as a direct payment's is.
   */
  const batchSettled = async (id: string, status?: RelayStatus) => {
    if (!session || session.locked) return;
    const record = wallet?.inFlight().find((item) => item.id === id);
    const label = session.vault.batchSlots?.[id];
    const slots = { ...session.vault.batchSlots };
    delete slots[id];
    session.vault.batchSlots = slots;
    const hash = status?.transactionHash ?? record?.transactionHash ?? "";
    if (label?.entry) {
      const entryId = label.entry.id ?? (hash || id);
      if (!session.vault.activity.some((item) => item.id === entryId))
        session.vault.activity.unshift({
          ...label.entry,
          id: entryId,
          timestamp: Date.now(),
          txHash: hash,
        });
    }
    await saveVault(session).catch(() => {});
    render((n) => n + 1);
    if (!label) return;
    playPaymentSound();
    setCollectNotice(
      record &&
        batchPayoutDeferred(wallet?.view?.logs ?? [], hash, record.nullifiers)
        ? WITHDRAWAL_DEFERRED
        : batchSettledNotice(label.title, label.amount),
    );
    if (wallet) void showBalances(wallet, session).catch(() => {});
    const memo = record?.request?.memo;
    if (
      memo &&
      (record.operation === "transfer" || record.operation === "direct")
    )
      void memoStoreFor(config)
        .then((store) => deliverMemo(store, memo))
        .catch(() => {});
  };
  /** The relayer client batched actions are followed with. */
  const batchRelayer = useMemo(
    () =>
      config.relayerUrl && config.sealPool
        ? () => batchFollower(config)
        : undefined,
    [config],
  );
  const batchLabels = session?.vault.batchSlots ?? {};
  const batchWaits = useBatchWaits({
    wallet: session && !session.locked ? wallet : undefined,
    relayer: batchRelayer,
    labels: batchLabels,
    until: batchUntil,
    settled: (id, status) => void batchSettled(id, status),
    // The relayer dropped it, or the chain ended it and freed its notes: the balance shows which.
    ended: () => {
      if (wallet && session) void showBalances(wallet, session).catch(() => {});
    },
  });
  // The relayer's queue, read every 30 s while a slot is pending, for its card: its batch's
  // size, and while it waits, the queue's coverage.
  const batchQueue = useRelayBatch(
    config,
    BATCH_QUEUE_MS,
    batchWaits.some((row) => isPendingBatchWait(row.wait)),
  );
  useEffect(() => {
    // Labels of records the wallet no longer keeps are dropped.
    if (!wallet || !session || session.locked || !session.vault.batchSlots)
      return;
    const kept = new Set(wallet.inFlight().map((record) => record.id));
    const stale = Object.keys(session.vault.batchSlots).filter(
      (id) => !kept.has(id),
    );
    if (!stale.length) return;
    const slots = { ...session.vault.batchSlots };
    for (const id of stale) delete slots[id];
    session.vault.batchSlots = slots;
    void saveVault(session).catch(() => {});
  }, [wallet, session, accountSyncedAt]);
  /** A batched action the person cleared once it ended unsettled. */
  const dismissBatch = (row: BatchWaitRow) => {
    if (!session) return;
    const slots = { ...session.vault.batchSlots };
    delete slots[row.id];
    session.vault.batchSlots = slots;
    void saveVault(session).catch(() => {});
    render((n) => n + 1);
  };
  /**
   * Send now: a batched action proved again on the direct route over the same notes and sent at
   * once, for the normal fee from a quote made now. Its batch slot is then skipped and never
   * charged. Its activity entry is recorded with the direct transaction.
   */
  /** A form's Send now for a payment waiting for its batch: its own review, as in Activity. */
  const sendWaitingNow = (id: string) => {
    const row = batchWaits.find((item) => item.id === id);
    if (row) sendBatchNow(row);
  };
  const sendBatchNow = (row: BatchWaitRow) => {
    if (!wallet || !session) return;
    const title = row.label?.title ?? batchActionTitle(row.record.operation);
    const amountText = row.label?.amount ?? "";
    prepareReview(
      async () => {
        const record = row.record;
        const at = record.request?.proof.position;
        const held = at && positions.find((p) => BigInt(p.id) === BigInt(at));
        if (!at || !held || !record.resend)
          throw new Error("This action can’t be sent again from this device.");
        const operation = relayOperationOf(record.operation);
        if (operation !== "transfer" && operation !== "withdraw")
          throw new Error("This action can’t be sent again from this device.");
        // Sending a queued withdrawal again spends the original shares. The
        // new fee changes what the wallet gets, so show it before confirming.
        const witness = record.resend.witness;
        const withdrawal =
          operation === "withdraw"
            ? withdrawalRequest(
                await readPayoutPreview(wallet.sdk.options, at),
                witness.recipient ?? "",
                "max",
                BigInt(witness.publicOut ?? "0"),
              )
            : undefined;
        // Its notes newer than every committed root: the quote shown prices the inline commit, as
        // the SDK never proves with a costlier quote asked after the review.
        const view = wallet.view;
        const newRoot = Boolean(
          view &&
            wallet.sdk
              .notes(view)
              .some(
                (n) =>
                  record.nullifiers.includes(n.nf) &&
                  !view.committedRoot(n.index + 1),
              ),
        );
        const relay = await fundsRelay(
          config,
          operation,
          at,
          wallet.chainTime,
          newRoot,
        );
        const plan = withdrawal?.price(relay);
        const display = plan
          ? withdrawalAmount(held, plan.net, "down")
          : amountText;
        const fee =
          operation === "withdraw"
            ? withdrawalAmount(held, relay.publicFee ?? 0n, "up")
            : positionSharesText(
                held,
                relay.fee?.shares ?? 0n,
                balances[held.id],
                "up",
              );
        const replacement = sendNowReview(title, fee);
        setReview({
          ...reviewFields(
            en("Send it now"),
            display,
            en("Send now terms"),
            en("Send now"),
          ),
          symbol: (row.label?.token ?? held.symbol) as TokenSymbol,
          submissionMethod: "relayer",
          relayed: true,
          action: "sendNow",
          ...replacement,
          ...(plan && withdrawal
            ? {
                details: [
                  ...replacement.details,
                  {
                    label: en("To"),
                    value: withdrawalAddress(withdrawal.address),
                  },
                ],
                terms: [
                  {
                    label:
                      held.mode === "aave"
                        ? en("Estimated payout")
                        : en("Wallet receives"),
                    value: display,
                    emphasis: true,
                  },
                  ...replacement.terms,
                  {
                    label: en("Total from balance"),
                    value: withdrawalAmount(held, plan.debit, "up"),
                  },
                ],
                caption: en(
                  "The same shares pay the new fee. Check the updated payout.",
                ),
              }
            : {}),
          execute: async () => {
            const out = await wallet.sendNow(
              record.id,
              withdrawal ? { ...relay, requote: undefined } : relay,
            );
            const label = session.vault.batchSlots?.[record.id];
            const hash = out.transactionHash ?? "";
            const paid =
              plan &&
              withdrawal &&
              settledWithdrawal(
                wallet.view?.logs ?? [],
                hash,
                at,
                withdrawal.address,
                plan.shares,
              );
            const actual = paid
              ? withdrawalAmount(held, paid.net, "down")
              : display;
            if (label?.entry) {
              const entryId = label.entry.id ?? (hash || record.id);
              if (!session.vault.activity.some((item) => item.id === entryId))
                session.vault.activity.unshift({
                  ...label.entry,
                  ...(plan
                    ? {
                        detail: actual,
                        amount: (paid?.assets ?? plan.assets).toString(),
                      }
                    : {}),
                  id: entryId,
                  timestamp: Date.now(),
                  txHash: hash,
                });
            }
            // Its wait is over: the slot is skipped, never charged.
            session.vault.batchSlots = {
              ...session.vault.batchSlots,
              [record.id]: {
                title,
                amount: actual,
                token: (row.label?.token ?? held.symbol) as TokenSymbol,
                queuedAt: row.label?.queuedAt ?? record.createdAt,
                deadline: Number(record.deadline),
                sentNow: true,
              },
            };
            await saveVault(session).catch(() => {});
            return {
              hash: out.transactionHash,
              ...(paid?.deferred
                ? { result: DEFERRED_RESULT }
                : { received: paid && actual }),
            };
          },
        });
      },
      false,
      draftFields(
        en("Send it now"),
        amountText,
        en("Send now terms"),
        en("Getting fee…"),
      ),
    );
  };
  const spendSigner = async (relay: unknown) =>
    relay ? undefined : await signer();
  const spendTerm = (relayed: boolean) =>
    relayed
      ? {
          label: en("Relay fee"),
          value: en("Taken from the amount, quoted when you confirm"),
        }
      : { label: en("Network gas"), value: en("Paid in ETH by your wallet") };
  /** A local review's fee row until `offerBatch` has quoted the relayed spend's fee. */
  const quotedSpendTerm = (relayed: boolean) =>
    relayed ? { label: en("Relay fee"), value: pendingValue } : spendTerm(false);
  const spendNeedsGas = (relayed: boolean) => {
    if (!relayed && !connection)
      throw relayerDown
        ? new RelayerUnreachableError()
        : new Error(
            "Connect a wallet to pay the network fee. The intent service isn’t available right now.",
          );
  };
  const positionOf = (asset: bigint) =>
    positions.find((p) => BigInt(p.id) === asset)?.id;
  /**
   * A review built from what this device holds, reading nothing: it shows at once, and is built
   * again once a sync under way has finished, so it sees every note. What stops it (`build`
   * throws) is said in the review then.
   */
  const prepareLocalReview = (
    build: () => NonNullable<typeof review>,
    [title, summaryTitle]: [string, string],
  ) => {
    const draft = (() => {
      try {
        return build();
      } catch {
        return draftFields(title, "", summaryTitle, en("Checking…"));
      }
    })();
    // A relayed spend the batch route may take is quoted on both routes first (`offerBatch`).
    prepareReview(async () => setReview(await offerBatch(build())), false, {
      ...draft,
      pending: en("Checking…"),
    });
  };
  /** Spend a matured refundable payment back into the main balance. */
  const reclaimPayment = (
    commitment: bigint,
    detail?: { asset: bigint; value: bigint },
  ) =>
    wallet &&
    session &&
    prepareLocalReview(() => {
      const position =
        detail && positions.find((p) => BigInt(p.id) === detail.asset);
      if (!position)
        throw new Error("This payment can’t be read on this device.");
      spendNeedsGas(relaySpends);
      return {
        ...reviewFields(
          en("Review reclaim"),
          noteAmount(detail.asset, detail.value),
          en("Reclaim terms"),
          en("Reclaim payment"),
        ),
        symbol: position.symbol as TokenSymbol,
        submissionMethod: relaySpends ? "relayer" : "wallet",
        relayed: Boolean(relaySpends),
        action: "reclaim",
        details: [
          { label: en("From"), value: en("Your unclaimed payment") },
          { label: en("To"), value: en("Your main balance") },
        ],
        note: en(
          "They didn’t claim it within 7 days, so you can take it back. After this they can’t claim it.",
        ),
        terms: [quotedSpendTerm(relaySpends)],
        // Relayed, it proves with the quote the review shows (`offerBatch`).
        execute: async () => wallet.reclaim(await signer(), commitment),
        batchable: {
          now: en("Take back now"),
          position: position.id,
          payWithWallet: async () => wallet.reclaim(await signer(), commitment),
          execute: async (relay) => {
            const sent = await wallet.reclaim(undefined, commitment, relay);
            return sent.batch
              ? queueBatch(sent.batch, {
                  title: en("Payment taken back"),
                  amount: noteAmount(detail.asset, detail.value),
                  token: position.symbol as TokenSymbol,
                })
              : sent;
          },
        },
      };
    }, [en("Review reclaim"), en("Reclaim terms")]);
  /** Take an unclaimed link's money back: spend it with the link's own keys. */
  const cancelLink = (commitment: bigint) =>
    wallet &&
    session &&
    prepareLocalReview(() => {
      const payment = sentLinks.find((p) => p.commitment === commitment);
      if (!payment)
        throw new Error("This link can’t be cancelled from this device.");
      const feeAt = positionOf(payment.asset);
      // The relayer takes its fee from the link's position, so it needs one listed here.
      const relayed = Boolean(relaySpends && feeAt);
      spendNeedsGas(relayed);
      return {
        ...reviewFields(
          en("Cancel payment link"),
          noteAmount(payment.asset, payment.value),
          en("Cancel terms"),
          en("Cancel link"),
        ),
        symbol: symbolOf(payment.asset) ?? (selected.symbol as TokenSymbol),
        submissionMethod: relayed ? "relayer" : "wallet",
        relayed,
        action: "reclaim",
        details: [
          { label: en("From"), value: en("Your payment link") },
          { label: en("To"), value: en("Your main balance") },
        ],
        note: en(
          "The money comes back to your main balance and the link stops working. If someone claims it first, there’s nothing left to cancel.",
        ),
        terms: [quotedSpendTerm(relayed)],
        // Relayed, it proves with the quote the review shows (`offerBatch`).
        execute: async () => wallet.cancelLink(await signer(), commitment),
        batchable: feeAt
          ? {
              position: feeAt,
              // A link no committed root holds yet: its quote prices the inline commit.
              newRoot: wallet.commitmentCommitsRoot(commitment),
              execute: async (relay: PositionActionRelay) => {
                const sent = await wallet.cancelLink(
                  undefined,
                  commitment,
                  relay,
                );
                return sent.batch
                  ? queueBatch(sent.batch, {
                      title: en("Payment link cancelled"),
                      amount: noteAmount(payment.asset, payment.value),
                      token:
                        symbolOf(payment.asset) ??
                        (selected.symbol as TokenSymbol),
                    })
                  : sent;
              },
            }
          : undefined,
      };
    }, [en("Cancel payment link"), en("Cancel terms")]);
  /** Move what an address holds of its largest position to the main balance. */
  const moveFromAddress = (index: number) =>
    wallet &&
    session &&
    prepareLocalReview(() => {
      const owner = owners.owners.find((item) => item.index === index);
      const [positionId] = Object.entries(owner?.balances ?? {})
        .filter(([, b]) => b.shares > 0n)
        .sort(([, a], [, b]) => (a.assets > b.assets ? -1 : 1))
        .map(([id]) => id);
      const position = positions.find((p) => p.id === positionId);
      if (!owner || !position)
        throw new Error("Nothing to move at this address.");
      needsGas();
      const balance = owner.balances[position.id];
      return {
        ...reviewFields(
          en("Move to main balance"),
          `${formatSwapAmount(balance.assets, position.decimals, position.symbol, "nearest")} ${position.symbol}`,
          en("Move terms"),
          en("Move to main balance"),
        ),
        symbol: position.symbol as TokenSymbol,
        submissionMethod: relayDirect ? "relayer" : "wallet",
        relayed: Boolean(relayDirect),
        action: "move",
        details: [
          { label: en("From"), value: owner.label },
          { label: en("To"), value: en("Main address") },
        ],
        note: en(
          "A private payment between your own addresses. Nothing public links them.",
        ),
        terms: [relayFeeTerm],
        execute: async () => {
          await owners.move(index, position.id);
          void owners.refresh();
        },
      };
    }, [en("Move to main balance"), en("Move terms")]);
  /** Claim the payment link this tab holds into the main balance. */
  const claimPendingLink = () =>
    claim &&
    wallet &&
    session &&
    prepareLocalReview(() => {
      spendNeedsGas(relaySpends);
      const { file } = claim.link;
      const asset = BigInt(file.position);
      return {
        ...reviewFields(
          en("Claim payment"),
          claim.amount ?? en("Payment link"),
          en("Claim terms"),
          en("Claim to my balance"),
        ),
        symbol: symbolOf(asset) ?? (selected.symbol as TokenSymbol),
        submissionMethod: relaySpends ? "relayer" : "wallet",
        relayed: Boolean(relaySpends),
        action: "claim",
        details: [
          { label: en("From"), value: en("A payment link") },
          { label: en("To"), value: en("Your main balance") },
        ],
        note: en(
          "Your app spends the link’s payment into your own address. After this, the link is used up.",
        ),
        terms: [quotedSpendTerm(relaySpends)],
        // Relayed, it proves with the quote the review shows (`offerBatch`).
        execute: async () => {
          await wallet.importPayment(file);
          await claimLink(undefined, await signer());
        },
        batchable: {
          now: en("Claim now"),
          position: positionOf(asset) ?? file.position,
          // A link no committed root holds yet: its quote prices the inline commit.
          newRoot: wallet.commitmentCommitsRoot(BigInt(file.commitment)),
          execute: async (relay) => {
            await wallet.importPayment(file);
            return claimLink(relay);
          },
        },
      };
      /** Claims the link's payment; on the batch route it records its entry once it settles. */
      async function claimLink(
        relay: PositionActionRelay | undefined,
        signer?: Awaited<ReturnType<typeof spendSigner>>,
      ) {
        const result = await wallet!.claim(
          signer,
          BigInt(file.commitment),
          relay,
        );
        const entry = {
          id: `claim:${BigInt(file.commitment)}`,
          kind: "receive" as const,
          token: (symbolOf(asset) ?? selected.symbol) as TokenSymbol,
          amount: file.shares,
          detail: claim!.amount ?? "Payment link",
          address: 0,
        };
        try {
          sessionStorage.removeItem(CLAIM_KEY);
        } catch {
          /* Nothing kept. */
        }
        setClaim(undefined);
        if (result.batch)
          return queueBatch(result.batch, {
            title: en("Payment link claimed"),
            amount: claim!.amount ?? en("Payment link"),
            token: entry.token,
            entry,
          });
        session!.vault.activity.unshift({
          ...entry,
          timestamp: Date.now(),
          txHash: result.transactionHash ?? "",
        });
        await saveVault(session!);
      }
    }, [en("Claim payment"), en("Claim terms")]);
  const conversionTicket = session && operation === "convert" && (
    <section className="panel position-panel position-ticket">
      <h2>{say(actionCopy.convert)}</h2>
      <PositionConversionEntry
        positions={positions}
        source={selected}
        // Only the same asset's other position receives a conversion.
        destination={
          target?.underlying === selected.underlying && target.id !== source
            ? target
            : undefined
        }
        choose={(position) => {
          setSource(position.id);
          chooseConversionDestination(position);
          setReview(undefined);
        }}
        network={reviewNetwork}
        amount={amount}
        setAmount={(value) => {
          setAmount(value);
          setReview(undefined);
        }}
        shares={balances[source]?.shares}
        shareDecimals={shareDecimals}
        hidden={hidden}
        busy={busy}
        submissionMethod={conversionMethod}
        chooseSubmission={setConversionPreference}
        relayConfigured={conversionRelayConfigured}
        canSubmit={conversionMethod === "wallet" || canRelayConversion}
        needsWallet={conversionMethod === "wallet" && !connection}
        submit={() => {
          if (conversionMethod === "wallet" && !connection) {
            connectWallet();
          } else {
            prepareReview(reviewOperation, true, operationDraft());
          }
        }}
      />
    </section>
  );
  const privateAddress = session && owners.main?.address;
  const incoming = wallet?.claimable ?? [];
  /** Each position's notes and whether combining them helps (combine-notes.ts). */
  const noteRows = wallet
    ? positionNotes(
        positions,
        wallet.spendable.map((n) => ({
          asset: n.note.asset,
          value: n.note.value,
          leaf: BigInt(n.nf),
        })),
        balances,
        new Set(
          intentRows
            .filter((row) => row.status === "open")
            .flatMap((row) => row.notes),
        ),
      )
    : [];
  /** A combine runs in the open tab, step by step, sent by the funding wallet: none is left
   * with a relayer to finish. */
  const unfinished: UnfinishedCombine[] = [];
  /**
   * Combine a position's notes into one, its fee taken from them; or, with `collect`, collect
   * received payments (`only` the one of that nullifier, when given), each paying its own claim
   * fee. A collect whose payments no committed root holds yet picks paying for one now first.
   */
  /** A combine's or a collect's review before its fees are quoted: what it does, in which balance. */
  const combineDraft = (
    feePosition: string,
    collect: boolean,
    payments = wallet?.claimable.length ?? 0,
  ): NonNullable<typeof review> | undefined => {
    const position = positions.find((p) => p.id === feePosition);
    if (!wallet || !position) return undefined;
    const own = wallet.collectable.filter(
      (n) => n.note.asset === BigInt(feePosition),
    ).length;
    const relayed = collect ? relaySpends : relayCombines && relaySpends;
    const after = combineSteps(own, relayed).length ? 1 : own;
    return {
      ...draftFields(
        collect ? en("Review collecting") : en("Review combining"),
        collect
          ? plural(payments, "# payment", "# payments")
          : plural(own, "# notes → {after}", "# notes → {after}", { after }),
        collect ? en("Collecting terms") : en("Combining terms"),
        relayed ? en("Getting fee…") : en("Checking…"),
      ),
      relayed,
      symbol: position.symbol as TokenSymbol,
      details: [{ label: en("Balance"), value: liveLabel(position) }],
      terms: [
        relayed
          ? { label: en("Relay fee"), value: pendingValue }
          : spendTerm(false),
      ],
    };
  };
  const combineNotes = (
    feePosition: string,
    collect = false,
    inPanel = false,
    only?: string,
  ) =>
    wallet &&
    session &&
    reviewWith(
      combineDraft(feePosition, collect, only ? 1 : undefined),
      inPanel,
    )(async () => {
      const position = positions.find((p) => p.id === feePosition)!;
      const name = label(position);
      // Each step is its own proof and transaction: a claim per received payment, or a merge of
      // up to eight notes at a time, into one. The relayer sends it when it serves the step.
      const own = wallet.collectable.filter(
        (n) => n.note.asset === BigInt(feePosition),
      ).length;
      const claims = collect
        ? wallet.claimable.filter((n) => !only || n.nf === only)
        : [];
      if (only && !claims.length)
        throw new Error(
          "This payment was collected already, or taken back by its sender.",
        );
      const payments = claims.length;
      // One route for every step: the relayer when it sends both merges and transfers (the last
      // two notes are joined by a transfer to this account), the funding wallet otherwise.
      const relayed = collect ? relaySpends : relayCombines && relaySpends;
      const steps = collect ? [] : combineSteps(own, relayed);
      const quote = {
        payments,
        proofs: payments + steps.length,
        notes: { before: own, after: steps.length ? 1 : own },
      };
      const held =
        quote.notes.before > quote.notes.after
          ? (noteRows.find((row) => row.id === feePosition)?.held ?? 0)
          : 0;
      spendNeedsGas(relayed);
      // The fee one step pays, from a quote now: each step is quoted again as it runs.
      const feeAt = collect
        ? positionOf(claims[0]?.note.asset ?? -1n)
        : feePosition;
      const onePosition =
        !collect || claims.every((n) => positionOf(n.note.asset) === feeAt);
      // Quotes now, for each kind of step this runs: a collect's claims and a combine's last
      // join are transfers, its other steps merges. Each claim pays in its payment's position:
      // every position a collect's payments are in is quoted.
      // A claim of a payment newer than every committed root commits the pool's current root
      // inline: its quote prices that in. The latest goes first, so the claims after it find
      // their payments under the root it committed.
      const claimsCommit = (at: string) =>
        claims.some(
          (n) => positionOf(n.note.asset) === at && wallet.claimCommitsRoot(n),
        );
      // A refused quote stops the review with its own reason, as `offerBatch`'s does: a fee over
      // the wallet's limit or a missing price feed is not worth trying again in a moment.
      const quoteNow = (operation: "transfer" | "consolidate", at = feeAt) =>
        relayed && at
          ? spendRelay(
              operation,
              at,
              operation === "transfer" && collect && claimsCommit(at),
            )
          : Promise.resolve(undefined);
      const claimPositions = [
        ...new Set(claims.map((n) => positionOf(n.note.asset))),
      ].filter((at) => at !== undefined);
      const merging = steps.filter((step) => step === "merge").length;
      const pairing = steps.length - merging;
      const [mergeRelay, transferRelay, claimRelays, batchClaim] =
        await Promise.all([
          merging ? quoteNow("consolidate") : Promise.resolve(undefined),
          !collect && pairing
            ? quoteNow("transfer")
            : Promise.resolve(undefined),
          Promise.all(claimPositions.map((at) => quoteNow("transfer", at))),
          // A collect's claims may also wait for the relayer's batch, where it is offered.
          collect && relayed && feeAt && onePosition
            ? batchGate("transfer", feeAt, claimsCommit(feeAt))
            : Promise.resolve(undefined),
        ]);
      /** The claim fee this review shows for each position's payments. */
      const claimFees = new Map(
        claimPositions.map((at, index) => [at, claimRelays[index]?.fee?.shares]),
      );
      const mergeFee = mergeRelay?.fee?.shares;
      const transferFee = collect
        ? feeAt === undefined
          ? undefined
          : claimFees.get(feeAt)
        : transferRelay?.fee?.shares;
      const textAt = (at: string | undefined, shares: bigint) => {
        const held = positions.find((p) => p.id === at);
        return held
          ? positionSharesText(held, shares, balances[held.id], "up")
          : undefined;
      };
      const feeText = (shares: bigint) => textAt(feeAt, shares);
      // Every step is quoted again as it runs, and stops before it spends if gas has moved its
      // fee past twice what this review shows.
      const reviewed = (operation: "transfer" | "consolidate", at: string) =>
        operation === "consolidate"
          ? mergeFee
          : collect
            ? claimFees.get(at)
            : transferFee;
      const claimTexts = claimPositions.map((at) => {
        const fee = claimFees.get(at);
        return fee === undefined ? undefined : textAt(at, fee);
      });
      const quotedAll = collect
        ? claimTexts.length > 0 && claimTexts.every((text) => text !== undefined)
        : (!merging || mergeFee !== undefined) &&
          (!pairing || transferFee !== undefined);
      const total = collect
        ? undefined
        : BigInt(merging) * (mergeFee ?? 0n) +
          BigInt(pairing) * (transferFee ?? 0n);
      const shown = collect
        ? quotedAll && claimTexts.join(", ")
        : quotedAll && total !== undefined && feeText(total);
      // A relayed collect or combine is confirmed only with the fees it shows.
      if (relayed && quote.proofs > 0 && !shown)
        throw new Error(
          "The intent service didn’t quote a fee for this. Try again in a moment.",
        );
      const feeTerm = shown
        ? {
            label: en("Relay fee"),
            value: collect
              ? en`${shown} per payment, quoted again for each`
              : steps.length > 1
                ? en`About ${shown} in all, each step quoted again as it runs`
                : en`${shown}`,
          }
        : spendTerm(false);
      // Offered only when the batch quote is the lower fee: each claim is a slot of the tier and
      // wait picked.
      const collectSettlement =
        collect && shown && transferFee !== undefined && feeText(transferFee)
          ? await batchOffer({
              gate: batchClaim,
              now: en("Collect now"),
              direct: {
                fee: shown,
                units: transferFee,
                review: { terms: [feeTerm] },
              },
              slot: async (slotRelay, window) => {
                const slotFee = slotRelay.fee?.shares ?? 0n;
                const slotShown = feeText(slotFee) ?? slotFee.toString();
                return {
                  fee: slotShown,
                  units: slotFee,
                  review: {
                    terms: [
                      {
                        label: en("Relay fee"),
                        value: en`${slotShown} per payment, quoted again for each`,
                      },
                      batchTerm(window),
                    ],
                  },
                  use: undefined,
                };
              },
            })
          : undefined;
      /**
       * A claim's batch slot at the tier and wait picked (`picked`, the reviewed slot), quoted
       * again as it runs, and refused if its fee more than doubled.
       */
      const batchSlot = async (
        at: string,
        newRoot: boolean,
        picked: PositionActionRelay,
      ) => {
        const batchFee = picked.fee?.shares;
        const quoted = await batchRelay(
          config,
          "transfer",
          at,
          wallet.chainTime,
          {
            newRoot,
            tier: picked.tier,
            window: newRoot ? FRESH_ROOT_BATCH_WINDOW : picked.timeoutSeconds,
          },
        ).catch(() => undefined);
        if (!quoted)
          throw new Error(
            "The relayer no longer offers to batch this payment. Review again to collect it now.",
          );
        const fee = quoted.relay.fee?.shares;
        if (
          at === feeAt &&
          fee !== undefined &&
          batchFee !== undefined &&
          fee > 2n * batchFee
        )
          throw new Error(
            `The relay fee rose to ${feeText(fee) ?? fee} since you reviewed ${feeText(batchFee) ?? batchFee}, so this step was not sent. Review again to finish.`,
          );
        return quoted.relay;
      };
      const guarded = async (
        operation: "transfer" | "consolidate",
        newRoot = false,
        at = feeAt ?? feePosition,
      ) => {
        const relay = await spendRelay(operation, at, newRoot);
        const limit = reviewed(operation, at);
        const fee = relay?.fee?.shares;
        const rose = (now: bigint | undefined, then: bigint | undefined) =>
          relay && then !== undefined && now !== undefined && now > 2n * then;
        if (rose(fee, limit))
          throw new Error(
            `The relay fee rose to ${textAt(at, fee!) ?? fee} since you reviewed ${textAt(at, limit!) ?? limit}, so this step was not sent. Review again to finish.`,
          );
        // Asked again with the inline commit priced in, a step is held to the same bound.
        return relay && limit !== undefined
          ? { ...relay, maxFee: 2n * limit }
          : relay;
      };
      setReview({
        title: collect ? en("Review collecting") : en("Review combining"),
        symbol: position.symbol as TokenSymbol,
        amount: collect
          ? plural(quote.payments, "# payment", "# payments")
          : plural(
              quote.notes.before,
              "# notes → {after}",
              "# notes → {after}",
              {
                after: quote.notes.after,
              },
            ),
        caption: collectionSummary({
          label: name,
          ...quote.notes,
          payments: quote.payments,
          steps: quote.proofs,
        }),
        summaryTitle: collect ? en("Collecting terms") : en("Combining terms"),
        confirmLabel: collect ? en("Collect payments") : en("Combine notes"),
        network: reviewNetwork,
        action: "collection",
        submissionMethod: relayed ? "relayer" : "wallet",
        relayed: Boolean(relayed),
        details: [
          {
            label: en("Balance"),
            value: liveLabel(position),
          },
        ],
        terms: [feeTerm],
        settlement: collectSettlement?.offer,
        note: (
          <Live
            text={() =>
              [
                t(
                  "Each step is a private proof made on this device. Other actions wait until it finishes.",
                ),
                held === 1 && t("A note held by an open order stays as it is."),
                held > 1 &&
                  plural(
                    held,
                    "# notes held by open orders stay as they are.",
                    "# notes held by open orders stay as they are.",
                  ),
              ]
                .filter(Boolean)
                .join(" ")
            }
          />
        ),
        execute: async () => {
          let queued: Awaited<ReturnType<typeof queueBatch>> | undefined;
          if (collect)
            // The latest payment goes first: the root its claim commits holds the others.
            for (const payment of [...claims].sort(
              (a, b) => b.index - a.index,
            )) {
              const at = positionOf(payment.note.asset);
              const fresh = wallet.claimCommitsRoot(payment);
              const picked = collectSettlement?.chosen()?.relay;
              if (picked && at) {
                // Each claim is its own slot in the relayer's batch; its entry waits for it.
                const out = await claimReceived(
                  payment,
                  await batchSlot(at, fresh, picked),
                );
                const held = positions.find((p) => p.id === at);
                if (out.batch && held)
                  queued = await queueBatch(out.batch, {
                    title: en("Payment collected"),
                    amount: noteAmount(payment.note.asset, payment.note.value),
                    token: held.symbol as TokenSymbol,
                    entry: {
                      id: collectRowId(payment),
                      kind: "receive",
                      token: held.symbol as TokenSymbol,
                      amount: payment.note.value.toString(),
                      detail: positionSharesText(
                        held,
                        payment.note.value,
                        shareRateOf(held, balances[held.id]),
                        "nearest",
                      ),
                    },
                  });
                continue;
              }
              const relay = at && (await guarded("transfer", fresh, at));
              await claimReceived(
                payment,
                relay || undefined,
                await spendSigner(relay),
              );
            }
          // Each step reads the notes again: a fee note's change, or one an order took since.
          else
            for (let step = 0; step < steps.length + 2; step++) {
              const free = wallet.collectable.filter(
                (n) => n.note.asset === BigInt(feePosition),
              );
              if (free.length < 2) break;
              if (step) proofControl.current?.control.beginProof();
              if (relayed && free.length === 2) {
                // The split's amount is fixed here, so its quote must already price the root
                // commit: a consolidation step's output is newer than every committed root.
                const leaves = free.map((n) => n.proof.leaf);
                const relay = await guarded(
                  "transfer",
                  wallet.commitsRoot(feePosition, 0n, leaves),
                );
                const fee = relay?.fee?.shares;
                if (!relay || fee === undefined)
                  throw new Error(
                    "The intent service didn’t quote joining the last two notes.",
                  );
                const total = free[0].note.value + free[1].note.value;
                if (total <= fee)
                  throw new Error(
                    "The last two notes hold less than the relay fee.",
                  );
                await wallet.split(
                  undefined,
                  feePosition,
                  total - fee,
                  leaves,
                  relay,
                );
              } else {
                const relay = relayed
                  ? await guarded("consolidate")
                  : undefined;
                await wallet.consolidate(
                  await spendSigner(relay),
                  feePosition,
                  relay,
                );
              }
            }
          const after = wallet.collectable.filter(
            (n) => n.note.asset === BigInt(feePosition),
          ).length;
          if (queued) return queued;
          return {
            result: collect
              ? [
                  en("Payments collected"),
                  en("Collected"),
                  en("Your private balance has been updated."),
                ]
              : [
                  en("Notes combined"),
                  en("Combined"),
                  combinedText(name, after),
                ],
          };
        },
      });
    });
  /** Collect now: one received payment's review, whatever its planned collection. */
  const collectNow = (payment: AccountNote) => {
    const at = positionOf(payment.note.asset);
    if (at) void combineNotes(at, true, false, payment.nf);
  };
  const feePositions = positions.filter(
    (p) => (balances[p.id]?.assets ?? 0n) > 0n,
  );
  const collectFee = feePositions.some((p) => p.id === source)
    ? source
    : feePositions[0]?.id;
  const cardRelayed = wallet?.claimable.length
    ? relaySpends
    : relaySpends && relayCombines;
  /** What both notes cards share: the notes, an unfinished combine, and how to finish it. */
  const notesCard = {
    rows: noteRows,
    unfinished,
    labelOf: (id: string) => {
      const position = positions.find((p) => p.id === id);
      return position && shownLabel(position);
    },
    canSponsor: canSponsorCollection,
    // The card's fee line is about collecting while payments wait, combining otherwise: routed
    // as that review routes it (collecting by transfers, combining by merges and a transfer).
    relayed: cardRelayed,
    walletFunded: !cardRelayed,
    busy,
    hidden,
    finish: () => {},
  };
  /** The Transfers page's card: received payments to collect, and notes to combine. */
  const collectionControls = session && wallet && (
    <CombineNotesCard
      {...notesCard}
      incoming={incoming.length}
      feeOptions={feePositions.map((p) => {
        const assets = balances[p.id]?.assets ?? 0n;
        return {
          id: p.id,
          symbol: p.symbol as TokenSymbol,
          label: shownLabel(p),
          detail: hidden
            ? "••••"
            : formatAssetUnits(
                Number(formatUnits(assets, p.decimals)),
                p.symbol as TokenSymbol,
              ),
        };
      })}
      feePosition={collectFee ?? source}
      chooseFee={(id) => setSource(id as typeof source)}
      combine={(id) => void combineNotes(id)}
      collect={() => {
        // The first payment names the balance the review shows; every payment is collected.
        const first = incoming[0]?.note.asset;
        const into = positions.find((p) => BigInt(p.id) === first);
        if (into) void combineNotes(into.id, true);
      }}
    />
  );
  /** The overview's notes view, under the balances they hold. A combine reviews in its panel. */
  const overviewNotes = session && wallet && (
    <CombineNotesCard
      {...notesCard}
      listAll
      combine={(id) => void combineNotes(id, false, true)}
    />
  );
  /**
   * What a new order or action can spend from a position: its balance less the
   * notes held by open orders (one order's notes cannot back another).
   */
  const reservedNullifiers = new Set(
    intentRows
      .filter((row) => row.status === "open")
      .flatMap((row) => row.notes),
  );
  /** Shares of a position held by open orders: each holds its whole input notes until it closes. */
  const sharesHeld = (id: string) => {
    const held = (wallet?.spendable ?? [])
      .filter(
        (n) =>
          n.note.asset === BigInt(id) && reservedNullifiers.has(BigInt(n.nf)),
      )
      .reduce((sum, n) => sum + n.note.value, 0n);
    const shares = balances[id]?.shares ?? 0n;
    return held > shares ? shares : held;
  };
  /** The same in assets, never more than the position's balance. */
  const heldByOrders = (id: string) => {
    const entry = balances[id];
    return entry?.shares ? (sharesHeld(id) * entry.assets) / entry.shares : 0n;
  };
  // The pages that prove: swaps, shielded transfers, and sends and withdrawals from any page.
  useProofWarmup(
    Boolean(session && wallet) &&
      (page === "swap" ||
        page === "margin" ||
        page === "leverage" ||
        page === "notes" ||
        actionDialog === "send" ||
        actionDialog === "withdraw"),
  );
  const tradable = (id: string) =>
    (balances[id]?.assets ?? 0n) - heldByOrders(id);
  /** What actions in flight hold, each named as this device saved it: what it pays, to whom, and
   * by when its batch must settle. */
  const inFlightHolds = Object.fromEntries(
    Object.entries(inFlightFunds).map(([id, hold]) => [
      id,
      {
        ...hold,
        actions: hold.actions.map((action) => {
          const label = session?.vault.batchSlots?.[action.id];
          const to = label?.entry?.recipient;
          return {
            ...action,
            amount: label?.amount,
            to: to && (addressName(to, known) ?? sealAddressLabel(to)),
            by: label && batchUntil(label.deadline),
          };
        }),
      },
    ]),
  );
  /** Each position's balance, what open orders hold of it and which (position-funds.ts). */
  const funds = positionFunds({
    positions,
    balances,
    notes: (wallet?.spendable ?? []).map((n) => ({
      asset: n.note.asset,
      value: n.note.value,
      leaf: BigInt(n.nf),
    })),
    orders: intentRows
      .filter((row) => row.status === "open")
      .map((row) => ({
        id: row.id,
        notes: row.notes,
        expiresAt: row.terms.expiresAt,
      })),
    inFlight: inFlightHolds,
  });
  /** Shares of a position in its token: at the public book's rate, else this account's; an idle
   * position has one share per unit. Unknown otherwise, and never shown as a count of
   * shares. */
  const orderShareUnits = (id: string, shares: bigint) => {
    const p = positions.find(
      (item) => item.id.toLowerCase() === id.toLowerCase(),
    );
    if (!p) return undefined;
    const booked = publicBook.assets(p.id, shares);
    if (booked !== undefined) return booked;
    const rate = balances[p.id];
    return rate?.shares
      ? (shares * rate.assets) / rate.shares
      : p.mode === "idle"
        ? shares
        : undefined;
  };
  /**
   * The Orders panel, from the account file at once: each order with its saved end, each
   * private-quote trade with its record and leg (order-history.ts). Each read of where the orders
   * stand (`wallet.intents()`, after a sync) then updates them in place, by id.
   */
  const intentBook = (loading = false) => {
    // The hash-based wallet reads every order it placed on each sync: nothing saved to merge.
    const listed = mergeOrders([], intentRows);
    const now = Date.now();
    const rows = orderHistoryRows(
      listed,
      session?.vault.activity ?? [],
      wallet?.state.rfqLegs ?? [],
      {
        position: (id) =>
          positions.find((p) => p.id.toLowerCase() === id.toLowerCase()),
        shareUnits: orderShareUnits,
        now,
      },
    ).map(({ order: row, ...item }): OrderRow & { open: boolean } => {
      const status = row && orderState(row, now);
      // Proved, but the hub never accepted it: nothing can fill it until it is sent.
      const unsent =
        row && status === "open" && !row.published
          ? unsentOrders[row.id.toLowerCase()]
          : undefined;
      return {
        ...item,
        status: unsent !== undefined ? ORDER_NOT_SENT : item.status,
        tone: unsent !== undefined ? "warn" : item.tone,
        actions: !row ? undefined : status === "prepared" ? (
          <div className="orders-row-actions">
            <button
              type="button"
              className="orders-action orders-cancel"
              disabled={busy}
              title={t(
                "Its proof was never made, so it was never published. Discarding it only removes it from this list.",
              )}
              onClick={() =>
                // Local only and instant: no progress panel.
                void wallet!
                  .discardIntent(row.id)
                  .then(() =>
                    setIntentRows((rows) =>
                      rows.filter((item) => item.id !== row.id),
                    ),
                  )
                  .catch((failure) => setError(errorText(failure)))
              }
            >
              {t("Discard")}
            </button>
          </div>
        ) : (
          status === "open" && (
            <div className="orders-row-actions">
              {unsent !== undefined && (
                <button
                  type="button"
                  className="orders-action orders-send"
                  disabled={busy || sendingOrder !== undefined}
                  aria-busy={sendingOrder === row.id}
                  title={`${t(ORDER_NOT_SENT_TITLE)}${unsent ? ` (${unsent})` : ""}`}
                  onClick={() => void sendOrder(row.id)}
                >
                  {t("Send")}
                </button>
              )}
              <button
                type="button"
                className="orders-action orders-cancel"
                disabled={busy}
                onClick={() => setCancelling(row.id)}
              >
                {t("Cancel")}
              </button>
            </div>
          )
        ),
      };
    });
    const open = rows.filter((row) => row.open);
    return (
      <OrdersPanel
        open={open}
        history={rows.filter((row) => !row.open)}
        loading={loading}
        slots={
          session
            ? {
                // An order without a proof holds no slot.
                used: listed.filter((row) => row.status === "open").length,
                total: ORDER_SLOTS - 1,
              }
            : undefined
        }
        toolbar={
          session && (
            <button
              type="button"
              className="orders-action"
              disabled={busy || refreshing}
              aria-busy={refreshing}
              onClick={refreshQuietly}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={refreshing ? "refresh-spinning" : undefined}
              />{" "}
              {t("Refresh")}
            </button>
          )
        }
      />
    );
  };
  const vaults = (view: "account" | "pool" = "account") => (
    <section className="panel position-panel">
      <div className="position-panel-heading">
        <div>
          <h2>
            {view === "pool"
              ? t("Pool assets")
              : session
                ? t("Your assets")
                : t("Supported assets")}
          </h2>
          {view === "account" && (
            <p>
              {t(
                "Idle balances stay in the pool. Aave positions earn variable yield.",
              )}
            </p>
          )}
        </div>
        {session && view !== "pool" && (
          <button
            type="button"
            className="icon-button position-refresh"
            aria-label={t("Refresh balances")}
            disabled={busy || refreshing}
            aria-busy={refreshing}
            onClick={refreshQuietly}
          >
            <RefreshCw
              size={18}
              className={refreshing ? "refresh-spinning" : undefined}
            />
          </button>
        )}
      </div>
      <div className="position-table">
        <table>
          <thead>
            <tr>
              <th scope="col">{t("Asset")}</th>
              <th scope="col">{t("Idle")}</th>
              <th scope="col">{t("Aave")}</th>
            </tr>
          </thead>
          <tbody>
            {config.tokens.map((token) => {
              const vault = (mode: PoolPosition["mode"]) =>
                positions.find(
                  (p) =>
                    p.underlying.toLowerCase() ===
                      token.address.toLowerCase() && p.mode === mode,
                );
              const idle = vault("idle"),
                aave = vault("aave");
              const value = (position: PoolPosition | undefined) => {
                if (!position) return t("Unavailable");
                if (view === "pool") {
                  const assets = markets.vaults[position.id]?.assets;
                  return assets === undefined
                    ? "—"
                    : formatAssetUnits(
                        Number(formatUnits(assets, position.decimals)),
                        token.symbol as TokenSymbol,
                      );
                }
                if (!session) return "—";
                if (hidden) return "••••";
                const balance = balances[position.id];
                return (
                  <>
                    {formatTokenAmount(
                      balance?.assets ?? 0n,
                      position.decimals,
                      position.symbol,
                      "down",
                    )}
                    {balance?.shares ? (
                      <small
                        className="position-share-balance"
                        title={formatUnits(
                          balance.shares,
                          balance.shareDecimals,
                        )}
                      >
                        {t("{amount} shares", {
                          amount: formatTokenAmount(
                            balance.shares,
                            balance.shareDecimals,
                            `${position.symbol} shares`,
                            "down",
                          ),
                        })}
                      </small>
                    ) : null}
                  </>
                );
              };
              return (
                <tr key={token.address}>
                  <th scope="row">
                    <span className="position-token">
                      {Object.hasOwn(ASSETS, token.symbol) && (
                        <TokenBadge symbol={token.symbol as TokenSymbol} />
                      )}
                      <span>{token.symbol}</span>
                    </span>
                  </th>
                  <td>{value(idle)}</td>
                  <td>{value(aave)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
  /**
   * Each position's balance as the Overview counts it: what can be spent or an open order holds,
   * and the change of actions in flight. What they spend beyond it shows there as pending.
   */
  const overviewBalances = Object.fromEntries(
    Object.entries(balances).map(([id, balance]) => [
      id,
      {
        ...balance,
        assets: balance.assets + (inFlightFunds[id]?.change ?? 0n),
      },
    ]),
  );
  /** Main balance plus every other address: the account's total. */
  const accountTotals = totalBalances(
    overviewBalances,
    owners.owners.map((owner) => owner.balances),
  );
  const elsewhere = owners.owners.filter(
    (owner) => ownerSummary(owner, positions) !== "Empty",
  );
  /** Money at other addresses: part of the total, moved to main to spend. */
  const ownerBreakdown = session && elsewhere.length > 0 && (
    <section
      className="panel position-panel owner-balances"
      aria-labelledby="owner-balances-title"
    >
      <div>
        <h2 id="owner-balances-title">{t("At your other addresses")}</h2>
        <p className="fine-print">
          {owners.autoMove && relayDirect
            ? t(
                "Part of your total. Spending, swaps and withdrawals use your main address, so move it there first, or let SEAL do it shortly.",
              )
            : t(
                "Part of your total. Spending, swaps and withdrawals use your main address, so move it there first.",
              )}
        </p>
      </div>
      <ul>
        {elsewhere.map((owner) => (
          <li key={owner.index}>
            <span>
              <strong>{owner.label}</strong>
              <small>{ownerSummary(owner, positions, hidden)}</small>
            </span>
            <button
              type="button"
              className="button secondary small-button"
              disabled={busy || !!owners.moving}
              onClick={() => moveFromAddress(owner.index)}
            >
              {t("Move to main balance")}
            </button>
          </li>
        ))}
      </ul>
      {owners.moving && (
        <p className="receive-moving" role="status">
          {t("Moving {amount} from {address} to your main balance…", {
            amount: owners.moving.display,
            address: owners.moving.label,
          })}
        </p>
      )}
    </section>
  );
  /** Whose valuation it is: the open account on this deployment. */
  const valuationAccount = session
    ? `${config.chainId}:${config.deploymentId}:${session.storageKey}`
    : "";
  /** The open account's balances are on screen: as saved, then as synced. */
  const balancesShown = !!session && balancesKnown;
  const phoneOverview = usePhoneLayout() && page === "overview";
  // A test payment can be claimed before the user backs up the recovery words.
  // Leave the account unverified so deposits still require the real check.
  const sepoliaClaim =
    !appShell &&
    config.chainId === 11155111 &&
    claim?.link.file.chainId === config.chainId &&
    claim.link.file.pool.toLowerCase() === config.pool.toLowerCase() &&
    !claim.error &&
    Date.now() < (claim.link.expiresAt ?? Infinity);
  // An open account needs its reminder even before the first network read.
  const needsRecovery = walletSession && !recoveryKept(walletSession.vault);
  const protectFunds =
    incoming.length > 0 ||
    (balancesShown &&
      (Object.values(balances).some((b) => b.shares > 0n) ||
        Object.values(inFlightFunds).some((hold) => hold.assets > 0n)));
  /** A send in the asset: each of the asset's positions' funds, once the balances show. */
  const sendFundsOf = (symbol: string) =>
    balancesShown
      ? positions.filter((p) => p.symbol === symbol).map((p) => funds[p.id])
      : undefined;
  const sendFunds =
    actionDialog === "send" && assetTransferAmount
      ? sendFundsOf(selected.symbol)
      : undefined;
  let sendUnits = 0n;
  try {
    sendUnits = parseUnits(amount || "0", selected.decimals);
  } catch {
    /* The panel says what is wrong with the amount. */
  }
  /** The position a preset send pays from: one that covers the amount (position-funds.ts). Never
   * moved under a review or a send under way. */
  const sendAutoSource =
    sendAuto && sendFunds && !busy && !review && !completed
      ? sendFrom(sendFunds, sendUnits, source)?.id
      : undefined;
  useEffect(() => {
    if (sendAutoSource && sendAutoSource !== source)
      setSource(sendAutoSource as typeof source);
  }, [sendAutoSource, source]);
  /** The account's last live valuation, kept in its account file: the last known balance in USD,
   * shown first, while the sync and prices refresh. */
  const valuationMemory = useLastValuation({
    session,
    account: valuationAccount,
    deployment: config,
    positions,
    // Never in the middle of an action: the write waits for the next valuation after it.
    canWrite: () => !working.current,
  });
  /**
   * The account's total in USD: live, or the last known balance (the current balances at the
   * newest known prices, or the account file's last total) while it refreshes. Only an account
   * never valued waits, in its loading state, for a first price.
   */
  const held = portfolioValuation({
    account: valuationAccount,
    positions: positions.map((position) => ({
      id: position.id,
      token: {
        symbol: position.symbol as TokenSymbol,
        decimals: position.decimals,
        mode: position.mode,
      },
      balance: (session ? accountTotals[position.id]?.assets : undefined) ?? 0n,
      apr: markets.vaults[position.id]?.apr ?? null,
      rateAt: markets.vaults[position.id]?.rateAt,
      feeBPS: markets.vaults[position.id]?.feeBPS ?? 0,
    })),
    prices,
    unlisted: unlistedPrices,
    last: valuationMemory.last,
  });
  // A live valuation of the balances on screen is the next visit's last known balance. (Before
  // they show, the balances read as zeros: nothing of that is kept.)
  const liveSnapshot = balancesShown ? held.snapshot : undefined;
  const rememberValuation = valuationMemory.remember;
  useEffect(() => {
    rememberValuation(liveSnapshot);
  });
  /** The total balance's own figures, split into what is idle and what is in Aave. */
  const split = idleAaveSplit(
    positions.map((p) => ({
      symbol: p.symbol,
      decimals: p.decimals,
      mode: p.mode,
      assets: (session ? accountTotals[p.id]?.assets : undefined) ?? 0n,
      valueUsd: held.assets.find(
        (asset) =>
          asset.symbol === p.symbol && asset.custody === (p.mode === "idle"),
      )?.valueUsd,
    })),
  );
  /** The card's figures: the live total, or the last known balance while it refreshes. */
  const accountFigures = balanceCardValuation(held, {
    open: !!session,
    shown: balancesShown,
  });
  const showMargin = page === "overview" && trading.available && !!session;
  const marginLink = useMarginTarget(page, navigate);
  const marginOwner = {
    config,
    marginKey: session?.vault.keys.marginKey,
    address: connection?.address,
  };
  const marginHistory = useMarginHistory(marginOwner);
  const marginBook = useMarginBook(
    marginOwner,
    marginHistory,
    showMargin ? "overview" : undefined,
  );
  const marginSummary = overviewPositions(
    marginBook.data?.market,
    marginBook.data?.positions ?? [],
    marginBook.data?.checkingPositions ?? marginBook.loading,
    marginBook.failed || !!marginBook.data?.incomplete,
  );
  /** A USD total is on hand: live, or the last known balance. False only for an account never
   * valued, until its first price. */
  const valued = accountFigures.valuationComplete;
  /** The APY and the daily estimate show: from current rates, or as last known. */
  const canProject = !!session && held.ratesKnown;
  const toggleBalance = () => setHidden(!hidden);
  /**
   * A saved account is still opening (page load): show its loading state, not
   * the signed-out invitation, so the page doesn't flash before the overview.
   */
  const accountOpening =
    !access.session &&
    (access.state === "opening-local" ||
      // A folder copy matters here only if device storage has no account.
      (appShell && !savedCount && appCopies === undefined));
  // There are no positions to list or project until the account is open.
  const desktop = !usePhonePage();
  const signedOutOverview = !access.session;
  const savedLocked =
    !access.session &&
    !accountOpening &&
    (access.accounts.length > 0 || (appShell && !!appCopies));
  /** The Overview is the locked account's card (LockedAccount), which unlocks in place. */
  const unlockOnPage = page === "overview" && savedLocked;
  useEffect(() => {
    // "open" shows in that card, which has no close button: it ends once the account opens or
    // the person leaves the Overview.
    if (unlockOnPage)
      return () =>
        setAccountPanel((panel) => (panel === "open" ? undefined : panel));
  }, [unlockOnPage]);
  const firstVisit = !access.session && !accountOpening && !savedLocked;
  // A narrowed Mac still has the desktop signup action, even at phone width.
  const mac = useMacApp();
  const desktopSetup = firstVisit && (desktop || mac === true);
  // The pool's public history is the long part of a first sync, and the same for everyone. Read
  // it while the person sets up the account, so their own sync has only the newest blocks left.
  const preparingAccount =
    !access.session && ((appShell && firstVisit) || !!accountPanel);
  useEffect(() => {
    if (!preparingAccount || !config.sealPool) return;
    let done = false;
    let reading = false;
    const history = poolHistoryFor(config);
    const read = async () => {
      if (done || reading || document.visibilityState !== "visible") return;
      reading = true;
      await history.sync().then(
        () => (done = true),
        () => {},
      );
      reading = false;
    };
    void read();
    const timer = setInterval(read, BACKGROUND_SYNC_MS);
    return () => {
      done = true;
      clearInterval(timer);
    };
  }, [preparingAccount, config]);
  /** Nothing saved to show yet: its first sync is still reading them. */
  const balancesLoading = !!access.session && !balancesShown && syncing;
  const splitTotals = idleAaveTotals(split, { hidden, shown: balancesShown });
  const valuationRefreshing = accountFigures.refreshing;
  const refreshMarkets = markets.refresh;
  const refreshValuation = useCallback(() => {
    refreshPrices();
    refreshMarkets();
  }, [refreshPrices, refreshMarkets]);
  // Aged or missing quotes and rates are asked for again by the time they age, then on a
  // bounded backoff while they stay so; meanwhile the card shows its estimate.
  useRefreshWhenStale(
    viewingPortfolio && balancesShown ? held.staleAt : undefined,
    refreshValuation,
  );
  const excludedNote = held.excluded.length
    ? t("Excludes {symbols}: no USD price available.", {
        symbols: held.excluded
          .map(String)
          .reduce((first, second) =>
            t("{first} and {second}", { first, second }),
          ),
      })
    : undefined;
  /** An account never valued still waits for its first price after a while: say so. */
  const [pricesSlow, setPricesSlow] = useState(false);
  const awaitingFirstPrice = balancesShown && !valued;
  useEffect(() => {
    setPricesSlow(false);
    if (!awaitingFirstPrice) return;
    const timer = setTimeout(() => setPricesSlow(true), SLOW_FIRST_PRICE_MS);
    return () => clearTimeout(timer);
  }, [awaitingFirstPrice]);
  const status = overviewStatus({
    locked: savedLocked,
    open: Boolean(access.session),
    synced: balancesShown,
    syncing,
    incoming: incoming.length,
    update: appUpdate.update,
    empty: positions.every((p) => (balances[p.id]?.assets ?? 0n) === 0n),
  });
  // A failed sync is said on the balance card while SEAL keeps trying, never in a dialog over the
  // page. Elsewhere only a refresh the person asked for, or an account with no figures yet, says it.
  const syncError = typeof requestError === "string" ? "" : requestError.sync;
  const inlineSyncError =
    syncError &&
    (viewingPortfolio ||
      (balancesShown &&
        !(typeof requestError !== "string" && requestError.asked)))
      ? syncError
      : "";
  // Refresh also retries a failed first sync when the account client
  // could not finish opening. The phone's pull gesture uses the same action.
  const refreshPrivate =
    status.kind === "retry"
      ? retryBalanceSync
      : session
        ? refreshQuietly
        : undefined;
  const refreshOverview =
    refreshPrivate &&
    (() => {
      if (showMargin) marginBook.refresh();
      return refreshPrivate();
    });
  const accountBalance = (
    <BalanceCard
      balance={accountFigures.balance}
      marginEquityUsd={balancesShown ? marginSummary.equity : undefined}
      totalUsd
      testnet={![1, 8453].includes(config.fork?.chainId ?? config.chainId)}
      fetchedAt={accountSyncedAt}
      holdingsKey={
        session
          ? [config.deploymentId, session.address, connection?.address].join(
              "/",
            )
          : "locked"
      }
      hidden={hidden}
      onToggle={session ? toggleBalance : undefined}
      // USD only once balances show: live, or the last known balance (syncing). An account never
      // valued keeps its loading state (syncing) until a first price; no yield known yet, a
      // skeleton. Never token amounts, never "unavailable".
      valuationComplete={accountFigures.valuationComplete}
      ratesLoading={accountFigures.ratesLoading}
      unavailable={accountFigures.unavailable}
      loading={accountOpening || balancesLoading}
      valuationNote={
        syncError && !syncing
          ? say(syncError)
          : !balancesShown || hidden
            ? undefined
            : awaitingFirstPrice && pricesSlow
              ? t(
                  "Prices are taking longer than usual. Your balance shows in USD as soon as one arrives.",
                )
              : excludedNote
      }
      // Saved figures hold still until the chain confirms them: no yield is added to them.
      paused={!accountSyncedAt}
      locked={!access.session && !accountOpening}
      unavailableLabel={
        access.session
          ? syncing
            ? t("Syncing balances…")
            : !online || syncFailure === "offline"
              ? t("No internet connection")
              : syncFailure === "rpcs"
                ? t("RPCs are currently unavailable")
                : t("Balance unavailable")
          : t("Open an account")
      }
      welcome={
        firstVisit
          ? {
              desktop: desktopSetup,
              create: () => setAccountPanel("create"),
              restore: () => setAccountPanel("restore"),
              disabled: accountBusy,
            }
          : undefined
      }
      balanceLabel={
        marginSummary.incomplete || marginSummary.checking
          ? t("Private balance")
          : t("Your total balance · Reference USD")
      }
      apr={accountFigures.apr}
      netApy={accountFigures.netApy}
      dailyYieldUsd={accountFigures.dailyYieldUsd}
      assetLabel={plural(
        config.tokens.length,
        "# supported assets",
        "# supported assets",
      )}
      // The badge shows sync and valuation refreshes. The status line names the figure.
      sync={
        valuationRefreshing && accountSyncedAt
          ? "syncing"
          : balanceSync({
              open: Boolean(access.session),
              syncing,
              shown: balancesShown,
              syncedAt: accountSyncedAt,
            })
      }
      status={
        balancesShown
          ? accountSyncedAt && !syncing
            ? t("{network} · Private balance", {
                network: say(networkName(config)),
              })
            : t("{network} · Saved balance", {
                network: say(networkName(config)),
              })
          : access.session
            ? t("Private account open on this device")
            : t("Restore with recovery words")
      }
      interactiveHighlight={!!access.session}
      account={
        access.accounts.length > 0 ? (
          <AccountSwitcher
            config={config}
            access={access}
            openPanel={setAccountPanel}
          />
        ) : undefined
      }
    />
  );
  const now = Date.now();
  const hint =
    notes?.since !== undefined && lastDeposit
      ? privacyHint(notes.since, lastDeposit.timestamp, now)
      : undefined;
  const waitFor = (hint: { needNotes: number; needHours: number }) =>
    hint.needNotes > 0 && hint.needHours > 0
      ? t(
          "For a withdrawal that’s hard to link to your last deposit, wait for about {notes} and {hours}.",
          {
            notes: plural(hint.needNotes, "# more notes", "# more notes"),
            hours: plural(hint.needHours, "# more hour", "# more hours"),
          },
        )
      : hint.needNotes > 0
        ? plural(
            hint.needNotes,
            "For a withdrawal that’s hard to link to your last deposit, wait for about # more notes.",
            "For a withdrawal that’s hard to link to your last deposit, wait for about # more notes.",
          )
        : plural(
            hint.needHours,
            "For a withdrawal that’s hard to link to your last deposit, wait for about # more hour.",
            "For a withdrawal that’s hard to link to your last deposit, wait for about # more hours.",
          );
  /** The account's privacy in the pool, on Activity (above its panel, whichever view is on). */
  const privacySummary = session && (
    <PrivacySummary
      notes={notes?.total}
      guidance={
        !hint
          ? t(
              "Every deposit, transfer and swap adds a note to the pool. Each new note makes yours harder to single out.",
            )
          : hint.good
            ? t("A withdrawal now is hard to link to your last deposit.")
            : waitFor(hint)
      }
      sinceDeposit={sinceLastDeposit(session.vault.activity, now)}
      onWithdrawalPrivacy={() => quickPages.go("withdraw")}
    />
  );
  /** The status card's seal: the party seal for a minute after a deposit, then the card's own. */
  const welcomeArt = (art: string) =>
    celebratedAt ? illustrations.party : art;
  const testTokens = (compact: boolean) =>
    TestTokens &&
    iPhoneApp() &&
    config.chainId === 11155111 &&
    !config.local && (
      <Suspense fallback={null}>
        <TestTokens
          compact={compact}
          claim={(code) => openPaymentLink(`#claim=${code}`)}
        />
      </Suspense>
    );
  const statusCard =
    status.kind === "welcome" ? (
      accountOpening ? null : (
        <FirstVisit
          testnet={![1, 8453].includes(config.fork?.chainId ?? config.chainId)}
          open={unlock}
          disabled={accountBusy}
        />
      )
    ) : status.kind === "syncing" ? (
      <AccountWelcome
        illustration={welcomeArt(illustrations.overview)}
        badge={t("PRIVATE SAVINGS")}
        title={t("Save and send privately.")}
        description={t("Explore deposits, swaps and private payments.")}
        action={
          // Loading is not an action: a status, no button.
          <span className="welcome-syncing" role="status">
            <RefreshCw
              size={15}
              className="rate-refreshing"
              aria-hidden="true"
            />
            {t("Syncing balances…")}
          </span>
        }
      />
    ) : status.kind === "retry" ||
      status.kind === "locked" ? null : status.kind === "collect" ? (
      <AccountWelcome
        badge={t("PAYMENT RECEIVED")}
        title={
          status.count === 1
            ? t("You received a private payment.")
            : plural(
                status.count,
                "You received # private payments.",
                "You received # private payments.",
              )
        }
        description={
          status.count === 1
            ? t("Collect it into your balance to use it.")
            : t("Collect them into your balance to use them.")
        }
        illustration={welcomeArt(illustrations.transfer)}
        action={
          <button
            className="text-button"
            disabled={accountBusy}
            onClick={() => navigate("notes")}
          >
            {t("Collect")} <ArrowRight size={15} />
          </button>
        }
      />
    ) : status.kind === "update" ? (
      <AccountWelcome
        badge={t("WHAT’S NEW")}
        title={say(status.update.title)}
        description={say(status.update.body)}
        illustration={welcomeArt(illustrations.party)}
        onDismiss={() => appUpdate.dismiss(status.update.id)}
        action={null}
      />
    ) : status.kind === "start" ? (
      <AccountWelcome
        illustration={welcomeArt(illustrations.overview)}
        badge={t("GET STARTED")}
        title={t("Add funds to your account")}
        description={t(
          "Shield funds from your wallet or share your SEAL address to receive a private payment.",
        )}
        action={
          <div className="funding-actions">
            <button
              className="text-button"
              disabled={accountBusy}
              onClick={goToDeposit}
            >
              {t("Shield assets")} <ArrowRight size={16} aria-hidden="true" />
            </button>
            <button
              className="text-button"
              disabled={accountBusy || !privateAddress}
              onClick={() => openAction("address")}
            >
              {t("Share address")} <QrCode size={16} aria-hidden="true" />
            </button>
          </div>
        }
      />
    ) : (
      // Nothing to act on: the money seal and a calm all-clear. The privacy figures are on Activity.
      <AccountWelcome
        allClear
        illustration={welcomeArt(illustrations.overview)}
        badge={t("NOTIFICATIONS")}
        title={t("You’re all caught up.")}
        description={t(
          "Payments you receive, filled orders and account alerts show up here.",
        )}
        action={
          <button className="text-button" onClick={() => navigate("activity")}>
            {t("See your privacy on Activity")} <ArrowRight size={15} />
          </button>
        }
      />
    );
  /** The account is still opening. Once it is open its orders show from the account file (each
   * with its saved end, order-history.ts), and the sync's read updates them in place. */
  const ordersLoading = !!access.session && syncing && !session;
  /** As the page opens, every main section of the Overview has what it shows, so they all appear
   * in the same frame: the balance (saved or synced) valued with its yield and each position's
   * rate (live, or the last known), and the open orders. A held asset never priced here waits
   * for the bound, then shows as a token amount. (The privacy figures are on Activity.) */
  const overviewReady =
    balancesShown &&
    valued &&
    held.ratesKnown &&
    !(intentsAvailable && ordersLoading);
  /** The boot screen covers the Overview's first load until then, so its sections appear in one
   * frame: while this device's accounts are still being read, and, for an account that reopens,
   * until its sections are ready or BOOT_HOLD_MS. A locked account, or none, shows the page as
   * soon as that read settles. Anything that asks for the person shows it at once: an error, a
   * panel, another page. */
  const bootHeld = useBootHold(() => page === "overview", {
    open: Boolean(access.session),
    ready: overviewReady,
    show:
      page !== "overview" ||
      (!access.session && !accountOpening) ||
      Boolean(error) ||
      accountPanel !== undefined ||
      actionDialog !== undefined,
  });
  const growth = (
    <GrowthPanel
      principal={held.totalUsd}
      apr={canProject ? held.weightedApr : undefined}
      netApy={canProject ? held.weightedApy : undefined}
      locked={!session}
      hidden={hidden}
      onReveal={toggleBalance}
      years={years}
      onYearsChange={setYears}
      monthly={monthly}
      onMonthlyChange={setMonthly}
      valuationUnavailable={!valued}
      loading={balancesShown && (!valued || !held.ratesKnown)}
      testnet={![1, 8453].includes(config.fork?.chainId ?? config.chainId)}
    />
  );
  /** This account's orders as its Activity reads them: an open one past its expiry is expired. */
  const ownIntentList: OwnRecords["intents"] = intentRows.map((row) => ({
    ...row,
    status: orderState(row, Date.now()),
  }));
  /** A position by its vault, or by its token when only that is named. */
  const positionAt = (address: string) =>
    positions.find((p) => p.id.toLowerCase() === address.toLowerCase()) ??
    positions.find((p) => p.underlying.toLowerCase() === address.toLowerCase());
  /** Shares as their asset, at this account's rate; idle shares are a fixed 10^6 a unit. */
  const shareAmount = (
    p: PoolPosition,
    shares: bigint,
    rounding: AmountRounding,
  ) => positionSharesText(p, shares, shareRateOf(p, balances[p.id]), rounding);
  /** A payment's or link's amount, to the nearest. */
  const noteShares = (asset: bigint, shares: bigint) => {
    const p = positions.find((item) => BigInt(item.id) === asset);
    return p && shareAmount(p, shares, "nearest");
  };
  /** Wallet-sent actions with no transaction hash that still hold notes: the person may release them. */
  const walletWaits =
    page === "activity" && wallet
      ? (wallet.state.inFlight ?? []).filter((record) =>
          releasableInFlight(record, wallet.chainTime),
        )
      : [];
  /** What this account's own records say of each of its actions (Activity page only). */
  const ownRecords: OwnRecords | undefined =
    page === "activity" && session
      ? {
          activity: session.vault.activity,
          intents: ownIntentList,
          legs: wallet?.state.rfqLegs ?? [],
          inFlight: wallet?.state.inFlight ?? [],
          payments: [
            ...outgoing.map((p) => ({
              commitment: p.commitment,
              kind: "reclaimable" as const,
              amount: noteShares(p.asset, p.value),
              to: knownRecipient(known, {
                spendKeyHash: p.recipientPk ? BigInt(p.recipientPk) : 0n,
              })?.name,
              state: wallet?.paymentStates.get(p.commitment),
            })),
            ...sentLinks.map((link) => ({
              commitment: link.commitment,
              kind: "link" as const,
              amount: noteShares(link.asset, link.value),
              state: wallet?.paymentStates.get(link.commitment),
              expiresAt: link.expiresAt ?? Number.MAX_SAFE_INTEGER,
            })),
            ...(wallet?.directs ?? []).map((sent) => ({
              commitment: sent.commitment,
              kind: "direct" as const,
              amount: noteShares(sent.note.asset, sent.note.value),
              to: knownRecipient(known, {
                spendKeyHash: sent.recipientPk ? BigInt(sent.recipientPk) : 0n,
              })?.name,
            })),
          ],
          transfers: Object.values(session.vault.transferRecords ?? {}),
          checkpoints: wallet?.state.accounts ?? [],
          credits: (wallet?.state.credits ?? []).map((c) => c.recoveryHash),
        }
      : undefined;
  const ownKeys = ownRecords && ownIndex(ownRecords);
  const detailFormat: DetailFormat = {
    shares: (id, shares, rounding) => {
      const p = positionAt(id);
      return p && shareAmount(p, shares, rounding);
    },
    assets: (id, units, rounding) => {
      const p = positionAt(id);
      return (
        p &&
        `${formatSwapAmount(units, p.decimals, p.symbol, rounding)} ${p.symbol}`
      );
    },
    token: (id) => {
      const p = positionAt(id);
      return p && { symbol: p.symbol, decimals: p.decimals };
    },
    shareUnits: (id, shares) => {
      const p = positionAt(id);
      const rate = p && balances[p.id];
      // At this account's rate; an idle position has one share per unit.
      return rate?.shares
        ? (shares * rate.assets) / rate.shares
        : p?.mode === "idle"
          ? shares
          : undefined;
    },
    blockTime: (block) =>
      wallet?.view?.head.number === block ? wallet.view.time * 1000 : undefined,
    position: (id) => {
      const p = positionAt(id);
      return p && shownLabel(p);
    },
    mode: (id) => positionAt(id)?.mode,
    date: activityDate,
    name: (address) =>
      address.startsWith("0x")
        ? connection &&
          address.toLowerCase() === connection.address.toLowerCase()
          ? t("Your funding wallet")
          : undefined
        : (addressName(address, known) ?? sealAddressLabel(address)),
    address: (index) => owners.label(index),
    intents: config.walletDeployment?.intents?.toLowerCase(),
    eth: config.walletDeployment?.eth?.toLowerCase(),
    now: Date.now(),
  };
  /**
   * How the account's own records are read, for its rows and their detail alike: a swap's row and
   * its detail come from the same reading (`activitySwap`), so they can't disagree. Off the
   * Activity page only what swaps need is gathered.
   */
  const swapRecords: OwnRecords | undefined =
    ownRecords ??
    (session && {
      activity: session.vault.activity,
      intents: ownIntentList,
      legs: wallet?.state.rfqLegs ?? [],
      inFlight: [],
      payments: [],
      transfers: [],
      checkpoints: [],
      credits: [],
    });
  const recordContext: DetailContext | undefined = swapRecords && {
    records: swapRecords,
    index: ownKeys ?? ownIndex(swapRecords),
    keys: poolKeys,
    format: detailFormat,
    ordersRead: accountSyncedAt > 0,
  };
  /** "DAI · Idle → USDC · Aave": the positions an order sells and buys. */
  const orderPositions = (intent: OwnRecords["intents"][number]) => {
    const sell = positionAt(intent.terms.sellPosition);
    const buy = positionAt(intent.terms.buyPosition);
    return sell && buy
      ? `${shownLabel(sell)} → ${shownLabel(buy)}`
      : t("Private account");
  };
  // Each order is a row: its swap, and the status its detail shows.
  const orderActivity = recordContext
    ? [...ownIntentList].reverse().flatMap((intent) => {
        const swap = activitySwap({ intent }, recordContext);
        return swap
          ? [
              {
                id: intent.id,
                detail: orderPositions(intent),
                date: swap.placedAt ?? Number(intent.terms.auctionStart) * 1000,
                ...swapRow(swap, hidden),
                kind: "swap",
                detailKey: `intent:${intent.id}`,
              },
            ]
          : [];
      })
    : [];
  const recentAccountActivity = (session?.vault.activity ?? [])
    // A swap's record whose order is listed is that order's row, not a second one.
    .filter((item) => !listedAsOrder(item, ownIntentList))
    .map((item) => {
      const swap =
        item.kind === "swap" && recordContext
          ? activitySwap({ activity: item }, recordContext)
          : undefined;
      return {
        id: item.id,
        title: item.id.startsWith("move:")
          ? t("Moved to main balance")
          : item.id.startsWith("claim:")
            ? t("Payment link claimed")
            : item.id.startsWith("collect:")
              ? t("Payment collected")
              : item.id.startsWith("arrival:")
                ? t("Payment received")
                : {
                    deposit: t("Deposit", undefined, "activity"),
                    send: t("Private transfer"),
                    receive: t("Received transfer"),
                    withdraw: t("Withdrawal"),
                    combine: t("Position conversion"),
                    swap: t("Swap", undefined, "activity"),
                    margin: t("Margin trade"),
                    reclaim: t("Transfer reclaimed"),
                  }[item.kind],
        // Which of this account's addresses it arrived at, or whom it went to.
        detail: item.id.startsWith("move:")
          ? t("From {address}", {
              address: say(owners.label(item.address ?? 0)),
            })
          : item.address !== undefined
            ? t("At {address}", { address: say(owners.label(item.address)) })
            : item.kind === "send" && item.recipient
              ? t("To {address}", {
                  address:
                    addressName(item.recipient, known) ??
                    sealAddressLabel(item.recipient),
                })
              : item.kind === "combine"
                ? t("Idle and Aave positions")
                : t("Private account"),
        date: item.timestamp,
        amount: hidden
          ? "••••"
          : say(capAmountText(activityAmount(item), "nearest")),
        asset: item.token as string | undefined,
        status: t("Complete"),
        settled: true,
        incoming: item.kind === "deposit" || item.kind === "receive",
        kind: item.kind as string,
        detailKey: `activity:${item.id}`,
        ...(swap && swapRow(swap, hidden)),
      };
    });
  /** Deposits and withdrawals are public; everything else in an account is a private action. */
  const activityKind = (kind: string): PoolEvent["kind"] =>
    kind === "deposit" || kind === "withdraw" ? kind : "action";
  // Newest first: an order's row sits where it was placed, among the rest.
  const accountActivity = [...recentAccountActivity, ...orderActivity].sort(
    (a, b) => b.date - a.date,
  );
  const activityTotals = { deposit: 0, action: 0, withdraw: 0 };
  for (const item of accountActivity) activityTotals[activityKind(item.kind)]++;
  const visibleActivity = accountActivity.filter(
    (item) =>
      page !== "activity" ||
      activityFilter === "all" ||
      activityKind(item.kind) === activityFilter,
  );
  /** The open row's detail: `activity:`, `intent:` or `pool:` and its id. */
  const openDetail = (() => {
    if (!activityOpen || !ownRecords || !recordContext) return undefined;
    const context = recordContext;
    const [kind] = activityOpen.split(":", 1);
    const id = activityOpen.slice(kind.length + 1);
    if (kind === "activity") {
      const item = ownRecords.activity.find((entry) => entry.id === id);
      return item && activityDetail({ activity: item }, context);
    }
    if (kind === "intent") {
      const intent = ownRecords.intents.find((entry) => entry.id === id);
      return intent && activityDetail({ intent }, context);
    }
    const event = poolHistory.all.find((entry) => entry.id === id);
    return (
      event && activityDetail({ event, keys: poolKeys.get(event.id) }, context)
    );
  })();
  /** On the Activity page this account's rows open what they were. */
  const opening = <Row extends { title: string }>(row: Row, key: string) =>
    page === "activity" && ownRecords
      ? {
          ...row,
          onToggle: () =>
            setActivityOpen((open) => (open === key ? undefined : key)),
          expandedContent: activityOpen === key && openDetail && (
            <ActivityDetailView
              detail={openDetail}
              chainId={config.chainId}
              hidden={hidden}
              showTitle={say(openDetail.title, "noun") !== say(row.title)}
            />
          ),
        }
      : row;
  const poolRows = visiblePool.map((event) => {
    const minutes = Math.max(1, Math.round((Date.now() - event.time) / 60_000));
    // Only an exact match makes a row this account's; anyone else's stays unknown.
    const proof = poolKeys.get(event.id);
    const own = ownKeys && ownership(event, proof, ownKeys);
    const key = `pool:${event.id}`;
    const action =
      event.kind === "action" && config.sealPool && proof
        ? publicActionRow(config.sealPool, proof, publicActions.get(proof))
        : undefined;
    const title =
      event.kind === "deposit"
        ? t("Deposit", undefined, "activity")
        : event.kind === "withdraw"
          ? t("Withdrawal")
          : (action?.title ?? t("Private action"));
    const ago =
      minutes < 60
        ? plural(minutes, "# min ago", "# min ago")
        : minutes < 2880
          ? plural(Math.round(minutes / 60), "# h ago", "# h ago")
          : plural(Math.round(minutes / 1440), "# days ago", "# days ago");
    const row = {
      id: event.id,
      title,
      // Public anyway: its transaction on the explorer, beside the row.
      link: transactionLink(config.chainId, event.transaction, title),
      swap: action?.swap,
      detail:
        own === "made"
          ? t("{time} · Yours", { time: ago })
          : own === "received"
            ? t("{time} · To you", { time: ago })
            : ago,
      date: event.time,
      amount:
        event.kind !== "action" && event.amount !== undefined && event.symbol
          ? formatAssetUnits(event.amount, event.symbol)
          : t("Hidden"),
      concealed: event.kind === "action" || event.amount === undefined,
      asset: event.kind !== "action" ? event.symbol : undefined,
      incoming: event.kind === "deposit",
      private: event.kind === "action",
      // Every pool row is a confirmed transaction: no status column.
      status: "",
      settled: true,
    };
    return own ? opening(row, key) : row;
  });
  const totalTiles = (totals: Record<PoolEvent["kind"], number> | undefined) =>
    [
      {
        value: "all",
        label: t("All"),
        count: totals && totals.deposit + totals.action + totals.withdraw,
      },
      { value: "deposit", label: t("Deposits"), count: totals?.deposit },
      { value: "action", label: t("Private actions"), count: totals?.action },
      { value: "withdraw", label: t("Withdrawals"), count: totals?.withdraw },
    ] as const;
  const activity = (limit: number) => (
    <ActivityPanel
      title={page === "activity" ? t("Activity") : t("Recent activity")}
      action={
        page === "activity" ? (
          <div
            className="activity-scope"
            role="group"
            aria-label={t("Whose activity")}
          >
            {(
              [
                ["mine", t("My activity")],
                ["pool", t("Pool activity")],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                aria-pressed={scope === value}
                onClick={() => {
                  setActivityOpen(undefined);
                  setActivityScope(value);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
          // "View all" always opens your own activity, whichever tab was used last.
          <ViewActivity
            onClick={() => {
              setActivityScope("mine");
              navigate("activity");
            }}
          />
        )
      }
    >
      {page === "activity" && scope === "pool" && (
        <ActivityTotals
          label={t("Pool activity filter")}
          tiles={totalTiles(
            poolHistory.status === "ready" ? poolHistory.totals : undefined,
          )}
          selected={poolFilter}
          onSelect={(value) => {
            setActivityOpen(undefined);
            setPoolShown(POOL_ACTIVITY_LIMIT);
            setPoolFilter(value);
          }}
          caption={
            poolHistory.status !== "ready"
              ? undefined
              : poolHistory.complete
                ? t("Since the pool opened")
                : t("In the blocks read so far")
          }
        />
      )}
      {page === "activity" && scope === "mine" && (
        <ActivityTotals
          label={t("Activity filter")}
          tiles={totalTiles(activityTotals)}
          selected={activityFilter}
          onSelect={(value) => {
            setActivityOpen(undefined);
            setActivityFilter(value);
          }}
        />
      )}
      {page === "activity" && scope === "pool" ? (
        <>
          <ActivityRows
            rows={poolRows.slice(0, POOL_ACTIVITY_LIMIT)}
            empty={
              <p className="activity-pool-empty" role="status">
                {poolHistory.older.refused
                  ? null
                  : poolHistory.status === "waiting" ||
                      poolHistory.older.loading
                    ? t("Reading recent pool activity…")
                    : t("No matching activity in the blocks checked.")}
              </p>
            }
          />
          {poolRows.length > POOL_ACTIVITY_LIMIT && (
            <>
              <p className="activity-older">{t("Older activity")}</p>
              <ActivityRows
                rows={poolRows.slice(POOL_ACTIVITY_LIMIT)}
                empty={null}
              />
            </>
          )}
          {(poolMatches.length > poolShown ||
            poolHistory.older.more ||
            poolHistory.older.refused) && (
            <button
              type="button"
              className="text-button activity-older-more"
              disabled={poolHistory.older.loading}
              onClick={() => {
                if (poolMatches.length <= poolShown)
                  poolHistory.older.load(
                    poolHistory.status === "ready" ? poolFilter : undefined,
                  );
                setPoolShown(
                  Math.min(poolShown, poolMatches.length) + POOL_ACTIVITY_LIMIT,
                );
              }}
            >
              {poolHistory.older.loading
                ? t("Reading older blocks…")
                : poolHistory.older.refused && poolMatches.length <= poolShown
                  ? t("Try again")
                  : t("Show older activity")}
            </button>
          )}
          {poolHistory.older.loading &&
            poolHistory.older.through !== undefined && (
              <p className="activity-pool-note" role="status">
                {t("Checked back to {date}", {
                  date: activityDate(poolHistory.older.through),
                })}
              </p>
            )}
          {poolHistory.older.refused && (
            <p className="activity-pool-note" role="status">
              {t(
                "Couldn’t load more activity. Try again or choose an RPC with full history in Settings.",
              )}
            </p>
          )}
          {poolHistory.complete &&
            poolShown > POOL_ACTIVITY_LIMIT &&
            poolMatches.length <= poolShown && (
              <p className="activity-pool-note" role="status">
                {t("You’ve reached the start of the pool’s history.")}
              </p>
            )}
          <p className="activity-pool-note">
            {t(
              "Up to {count} entries at a time. Deposits, withdrawals and verified public swaps show amounts. Transfer and private quote amounts stay hidden.",
              { count: POOL_ACTIVITY_LIMIT },
            )}
          </p>
        </>
      ) : (
        <>
          {wallet && (
            <BatchWaits
              rows={batchWaits}
              busy={busy}
              hidden={hidden}
              queue={batchQueue}
              sendNow={sendBatchNow}
              dismiss={dismissBatch}
            />
          )}
          {page === "activity" && wallet && walletWaits.length > 0 && (
            <ul
              className="activity-wallet-waits"
              aria-label={t("Waiting for your wallet")}
            >
              {walletWaits.map((record) => (
                <li key={record.id}>
                  <p>
                    {t(
                      "No transaction from your wallet was recorded for this action. Its funds stay held for a few minutes. If your wallet did send it, it still completes.",
                    )}{" "}
                    <time dateTime={new Date(record.createdAt).toISOString()}>
                      {activityDate(record.createdAt)}
                    </time>
                  </p>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => wallet.cancelInFlight(record.id),
                        false,
                        en("Releasing the held funds"),
                        { needsNotes: false },
                      )
                    }
                  >
                    {t("Stop waiting for this transaction")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <ActivityRows
            rows={visibleActivity
              .slice(0, limit)
              // Only the Activity page shows a stablecoin's every decimal.
              .map((row) =>
                opening(
                  page === "activity" ? row : summaryRow(row),
                  row.detailKey,
                ),
              )}
            empty={
              <EmptyState
                title={t("Your story starts here")}
                description={t(
                  "Shield funds from your wallet or share your SEAL address to receive a private payment.",
                )}
                illustration={illustrations.transfer}
                action={
                  <button
                    className="button primary"
                    onClick={() => openAction("deposit")}
                  >
                    {t("Shield an asset")}
                  </button>
                }
              />
            }
          />
        </>
      )}
    </ActivityPanel>
  );
  const poolAssets = page === "pool" ? poolAssetGroups(config, markets) : [];
  const aaveFor = (symbol: string) =>
    positions.find(
      (position) => position.symbol === symbol && position.mode === "aave",
    );
  const aaveApy = (vault?: PoolPosition) => {
    const rate = vault && markets.vaults[vault.id];
    return rate?.apr == null
      ? undefined
      : Math.expm1(rate.apr * (1 - rate.feeBPS / 10000));
  };
  const assetBalance = (symbol: string, pool: boolean) =>
    positions
      .filter((position) => position.symbol === symbol)
      .reduce(
        (total, position) =>
          total +
          ((pool
            ? markets.vaults[position.id]?.assets
            : balances[position.id]?.assets) ?? 0n),
        0n,
      );
  const privateTokens = [
    ...new Set(positions.map((p) => p.symbol as TokenSymbol)),
  ];
  // The ticket selects the idle or Aave position once balances are known.
  function swapPositions(
    from = preferredSwapToken(privateTokens),
    to = preferredSwapToken(privateTokens, from),
  ) {
    return {
      sell: positions.find((p) => p.symbol === from)!.id,
      buy: positions.find((p) => p.symbol === to)!.id,
    };
  }
  /** Private balance per asset, in asset units, for the Shield and Transfers cards. */
  const shieldedBalances = Object.fromEntries(
    privateTokens.map((symbol) => {
      const token = positions.find((p) => p.symbol === symbol)!;
      return [
        symbol,
        Number(formatUnits(assetBalance(symbol, false), token.decimals)),
      ];
    }),
  );
  /** Per asset, its positions' funds, for the Shield and Transfers cards (position-funds.ts). */
  const fundsBySymbol = balancesShown
    ? Object.fromEntries(
        privateTokens.map((symbol) => {
          const own = positions.filter((p) => p.symbol === symbol);
          return [
            symbol,
            {
              decimals: own[0].decimals,
              positions: own.map((p) => funds[p.id]),
            },
          ];
        }),
      )
    : undefined;
  // A WETH deposit from the user's own wallet pays with its ETH, unless they chose WETH.
  const ethDeposits = Boolean(config.walletDeployment?.eth);
  const depositsEth = ethDeposits && payWithEth && depositMethod === "wallet";
  /** The Shield card's wallet balances: what a deposit of each asset would spend. */
  const walletDeposits = walletBalances && {
    ...walletBalances.tokens,
    ...(depositsEth ? { WETH: walletBalances.eth } : {}),
  };
  // The review can switch between ETH and WETH, so either may cover a WETH deposit. With one
  // unread, neither limits it.
  const walletLimit: Partial<Record<TokenSymbol, number>> = {};
  if (ethDeposits && walletBalances)
    walletLimit.WETH = Math.max(
      walletBalances.tokens.WETH ?? Infinity,
      walletBalances.eth ?? Infinity,
    );
  /** The position to spend `value` of `symbol` from: idle first, then any that can pay it now. */
  const sourceFor = (symbol: TokenSymbol, value: string) => {
    const versions = positions.filter((p) => p.symbol === symbol);
    let units = 0n;
    try {
      units = parseUnits(value, versions[0]?.decimals ?? 18);
    } catch {
      /* The card validated the amount. */
    }
    const free = (p: PoolPosition) =>
      funds[p.id] ? freeFunds(funds[p.id]) : 0n;
    return (
      versions.find((p) => p.mode === "idle" && free(p) >= units) ??
      versions.find((p) => free(p) >= units) ??
      versions[0]
    );
  };
  const idleFor = (aave: PoolPosition) =>
    positions.find(
      (p) =>
        p.mode === "idle" &&
        p.underlying.toLowerCase() === aave.underlying.toLowerCase(),
    );
  const detailToken =
    detail.symbol &&
    config.tokens.find((token) => token.symbol === detail.symbol);
  const detailPositions = positions.filter(
    (p) => p.symbol === detailToken?.symbol,
  );
  const detailAave = detailToken && aaveFor(detailToken.symbol);
  const detailIdle = detailAave && idleFor(detailAave);
  function startYieldConversion(
    from: PoolPosition,
    to: PoolPosition,
    all = false,
  ) {
    selectOperation("convert");
    setSource(from.id);
    setDestination(to.id);
    setError("");
    // From the "Earn yield" nudge: start with every idle unit, as Max does.
    if (all) {
      setAmount(formatUnits(balances[from.id]?.assets ?? 0n, from.decimals));
      setConvertAll(true);
    }
    setActionDialog("aave-yield");
  }
  const selectAsset = (
    action: "deposit" | "withdraw" | "send",
    symbol: TokenSymbol,
  ) => {
    // Sends start from a position that holds the asset, the larger one first; withdrawals from
    // the Aave one when it holds any, as Aave pays them out (aave-payout.ts). Deposits go to the
    // Aave position when there is one.
    const held = positions
      .filter(
        (position) =>
          position.symbol === symbol && Boolean(balances[position.id]?.shares),
      )
      .sort((a, b) =>
        (balances[b.id]?.assets ?? 0n) > (balances[a.id]?.assets ?? 0n)
          ? 1
          : -1,
      );
    // Deposits earn by default: the Aave vault when the asset has one.
    const vault =
      action === "deposit"
        ? (positions.find(
            (position) =>
              position.symbol === symbol && position.mode === "aave",
          ) ?? positions.find((position) => position.symbol === symbol))
        : action === "withdraw"
          ? preferEarning(held)
          : held[0];
    if (vault) setSource(vault.id);
    openAction(action);
  };
  // The landing draft opens once the account it needs is open and synced:
  // unlock (or setup) first in the dock, then the filled form.
  useEffect(() => {
    const draft = landingDraft;
    if (!draft) return;
    const step = landingDraftStep({
      needsAccount: true,
      busy: accountBusy,
      ready: Boolean(session && wallet),
      opened: Boolean(access.session),
      access: access.state,
      prompted: landingPrompted.current,
      panelOpen: Boolean(accountPanel),
    });
    if (step === "wait") return;
    if (step === "unlock") {
      landingPrompted.current = true;
      setAccountPanel("open");
      return;
    }
    setLandingDraft(undefined);
    if (step === "drop") return;
    if (draft.action === "swap") {
      navigate("swap", swapPositions(draft.asset, draft.destination));
    } else if (draft.action === "deposit") selectAsset("deposit", draft.asset);
    else openAction(draft.action);
    // Like the Shield card: the position that covers the amount, in the asset.
    if (draft.action !== "deposit") {
      const from = sourceFor(draft.asset, draft.amount);
      if (from) setSource(from.id);
    }
    setAmount(draft.amount);
    if (draft.action === "send") {
      setAssetTransferAmount(true);
      setSendAuto(true);
      setRecipient(draft.recipient ?? "");
    }
    // Show the recovery check before a first web deposit.
    if (draft.action === "deposit" && depositGate(session?.vault))
      setAccountPanel("recovery-file");
  }, [
    landingDraft,
    accountBusy,
    session,
    wallet,
    access.session,
    access.state,
    accountPanel,
  ]);
  const feedbackError =
    error ||
    (!busy && access.error !== dismissedAccessError ? access.error : "");
  // Another tab holding the lock is a normal signed-out state. Keep the
  // handoff on the locked Overview. Everywhere else Unlock already calls
  // openHere, and only a refused request needs feedback.
  const otherTab =
    feedbackError === "This account is open in another tab." ||
    feedbackError === "This account is now open in another tab." ||
    (unlockOnPage && !error && access.state === "in-use-elsewhere");
  const canDiscard =
    submission?.phase === "proving" || submission?.phase === "ready";
  const cancelProof = () => proofControl.current?.control.cancel();
  const cancelProofButton = (
    <button
      type="button"
      className="button secondary cancel-proof-button"
      onClick={cancelProof}
    >
      {t("Cancel proof generation")}
    </button>
  );
  const proofActions =
    canDiscard &&
    (submission.phase === "ready" ? (
      <SubmissionStatus
        state={submission}
        order={!!review?.publish}
        submit={() => proofControl.current?.control.approve()}
        edit={cancelProof}
        editLabel={t("Discard proof")}
        now={submissionTime}
      />
    ) : (
      cancelProofButton
    ));
  /**
   * A send or withdrawal the relayer didn't take, or refused before sending its transaction: the
   * funding wallet can send it instead, or it can be reviewed again with a fresh quote.
   */
  const relayStopped =
    actionProgress?.failed &&
    actionProgress.method === "relayer" &&
    actionStepIndex(actionProgress) <= 2 &&
    (operation === "send" || operation === "withdraw") &&
    (!review?.action || review.action === "direct" || review.action === "link");
  const backToDetails = () => {
    setError("");
    setReview(undefined);
  };
  const failedActionButtons = relayStopped && actionProgress.failed?.pending ? (
    <button
      type="button"
      className="button primary full-width"
      disabled={busy}
      onClick={() => {
        backToDetails();
        navigate("activity");
      }}
    >
      {t("View activity")}
    </button>
  ) : relayStopped && (
    <>
      <button
        type="button"
        className="button primary full-width"
        disabled={busy}
        onClick={() => {
          backToDetails();
          prepareReview(() => reviewOperation(), false, operationDraft());
        }}
      >
        {t("Try again")}
      </button>
      <button
        type="button"
        className="button secondary full-width"
        disabled={busy}
        onClick={() => {
          const action = operation as "send" | "withdraw";
          setFundsPreferences((previous) => ({
            ...previous,
            [action]: "wallet",
          }));
          backToDetails();
          if (!connection) connectWallet();
        }}
      >
        {connection
          ? t("Send it from my wallet instead")
          : t("Connect a wallet to send it yourself")}
      </button>
    </>
  );
  /** A maker trade's relay fee, in the sold token where the balance prices its shares. */
  const relayFeeText = (feeShares: bigint) => selectedShares(feeShares, "up");
  /** The Swap tab can be used; without an account a market quote still previews it. */
  const swapOffered = session ? marketAvailable : !!swapQuoter(config);
  /** From a Private quotes notice: the same amount on the Swap tab. */
  const useSwapInstead = () => {
    setError("");
    setReview(undefined);
    rfq.setMakersOpen(false);
    setOrderType("market");
  };
  /** What holds the account while a form is locked: the running job's step, else its title. */
  const busyReason = busy
    ? say(message || progressTitle || en("Finishing the last action…"))
    : access.state === "opening-local"
      ? t("Opening your account on this device…")
      : undefined;
  const transactionProgress = (
    <div>
      {actionProgress && submission?.phase !== "ready" ? (
        // A private action, step by step. The proof can be cancelled only while it runs.
        <ActionSteps
          progress={actionProgress}
          proofs={proofs}
          controls={
            submission?.phase === "proving" && !actionSent(actionProgress)
              ? cancelProofButton
              : undefined
          }
        />
      ) : canDiscard ? (
        <>
          <ProofStatus
            proofs={proofs}
            preparing={submission?.phase === "proving" && !proofs.length}
            // An order that splits its note first: both proofs, one progress.
            total={orderStep !== undefined ? 2 : undefined}
          />
          {proofActions}
        </>
      ) : orderStep === 0 && proofs.length ? (
        // Between an order's two proofs, while its balance is prepared: still one progress.
        <ProofStatus proofs={proofs} total={2} detail={say(message)} />
      ) : submission?.intentStatus ? (
        // Handed to the intent service: show what it reports, stage by stage.
        <SubmissionStatus
          state={submission}
          order={!!review?.publish}
          submit={() => {}}
          now={submissionTime}
        />
      ) : depositTracker ? (
        // A deposit, stage by stage: the running one says what is happening.
        <DepositSteps tracker={depositTracker} detail={say(message)} />
      ) : rfq.running ? (
        <RfqSteps progress={rfq.running} />
      ) : (
        <div className="position-transaction-wait">
          <SealProgress label={say(progressTitle)} />
          <p className="position-request-copy" role="status">
            {message ? say(message) : t("Preparing your request…")}
          </p>
        </div>
      )}
    </div>
  );
  const fundsAction =
    actionDialog && actionDialog in fundsActionTitles
      ? (actionDialog as FundsAction)
      : undefined;
  const actionModal =
    !otherTab &&
    Boolean(fundsAction || assetYieldConversion || review || completed);
  /** The transaction flow shows in the Positions and notes panel, not in the dialog. */
  const flowInPanel =
    reviewInPanel &&
    page === "overview" &&
    actionModal &&
    !fundsAction &&
    !assetYieldConversion;
  const visibleReceipt = !busy && !executingReview ? completed : undefined;
  /** The review owns the only submit action on every screen size. */
  function orderAction() {
    if (!review?.publish || completed || executingReview) return;
    if (review.pending)
      return feedbackError
        ? undefined
        : { label: review.pending, submit: () => {}, disabled: true };
    if (review.needsFunding)
      return {
        label: connection ? t("Try again") : t("Connect wallet"),
        disabled: walletConnecting,
        submit: connection ? () => preparedLast.current?.() : openOrderWallet,
      };
    // A quote that was already taken is never offered again.
    if (!review.execute || (review.rfq && !rfq.selected)) return;
    return {
      label: review.rfq
        ? t("Accept quote")
        : review.title === "Review limit order"
          ? t("Place limit order")
          : t("Submit swap"),
      submit: () => confirmReview(),
      disabled: Boolean(
        review.rfq && !(rfq.selected && offerLive(rfq.selected)),
      ),
    };
  }
  const orderSubmit = orderAction();
  /** A market swap the panel follows, step by step, in place of a receipt. */
  const followedSwap =
    visibleReceipt?.swap && marketSwap?.id === visibleReceipt.swap
      ? marketSwap
      : undefined;
  const preparingSwap =
    executingReview && review?.marketSwap && !feedbackError
      ? {
          review,
          proofs,
          message,
          orderStep,
          publishing: orderStep !== 0 && submission?.phase === "submitting",
          controls: proofActions,
        }
      : undefined;
  const swapProgress = followedSwap
    ? { swap: followedSwap }
    : preparingSwap && { preparation: preparingSwap };
  const receiveModal =
    !otherTab && (actionDialog === "receive" || actionDialog === "address");
  const editingFunds =
    !review && !completed && !busy && !feedbackError ? fundsAction : undefined;
  function closeTransaction() {
    if (canDiscard) {
      cancelProof();
      return;
    }
    if (busy) return;
    setError("");
    setReview(undefined);
    setCompleted(undefined);
    setActionDialog(undefined);
    setReviewInPanel(false);
  }
  /**
   * Preparing the review on screen stopped: it says why itself, with a retry. Notes to combine, a
   * relayer that is down and a maker that didn't settle keep their own notice, with its fix.
   */
  const preparingFailed = Boolean(
    review?.pending &&
      feedbackError &&
      !busy &&
      !otherTab &&
      !feedbackError.startsWith("Collect your notes first") &&
      feedbackError !== RELAYER_UNREACHABLE &&
      !feedbackError.startsWith(MAKER_DID_NOT_SETTLE),
  );
  /**
   * A review on screen, before it runs. Its ✕ (and Escape) closes just the review, as its Cancel
   * and Edit details did: back to the swap ticket, or to the Send, Withdraw, Deposit or conversion
   * form in the same panel, with what was entered. A proof made early for it is dropped with it,
   * and one still being prepared stays closed.
   */
  const reviewOpen =
    Boolean(review) &&
    !followedSwap &&
    !visibleReceipt &&
    (!feedbackError || preparingFailed) &&
    !executingReview;
  /**
   * On the Swap page, the panel that follows review: the swap in
   * progress, sent and filled. It sizes to what it shows, glides between sizes, and has a plain
   * edge (no pointer-lit outline).
   */
  const swapStatusPanel = page === "swap" && !reviewOpen;
  function closeReview() {
    if (review?.pending) setProgressTitle("");
    if (preparingFailed) setError("");
    setReview(undefined);
    setReviewInPanel(false);
  }
  /**
   * The Transfers page's send card changed: a review of the send as it was closes, with what it
   * says went wrong. Review opens a new one from the card. Nothing changes once a send is under
   * way, or done.
   */
  function editSend() {
    if (!review || busy || executingReview || completed) return;
    setError("");
    setReview(undefined);
    setReviewInPanel(false);
  }
  /** What the transaction dialog, or the Positions and notes panel, is titled. */
  const transactionTitle =
    (followedSwap && marketSwapTitle(followedSwap)) ??
    visibleReceipt?.title ??
    (feedbackError && !preparingFailed
      ? en("Request status")
      : busy && !review?.pending
        ? preparingSwap
          ? en("Swap in progress")
          : progressTitle
        : (review?.title ??
          (fundsAction
            ? fundsActionTitles[fundsAction]
            : assetYieldConversion
              ? yieldTitle
              : en("Transaction"))));
  /** The transaction flow: a review, its progress and result, or an action's details. */
  const transactionBody = swapProgress ? (
    <MarketSwapStatus
      {...swapProgress}
      close={closeTransaction}
      tryAgain={() => {
        if (!followedSwap) return;
        // The same trade on the ticket, which quotes it afresh.
        closeTransaction();
        setOrderType("market");
        setSource(followedSwap.sell.position);
        setDestination(followedSwap.buy.position);
        setAmount(followedSwap.sell.amount);
      }}
    />
  ) : visibleReceipt ? (
    <TransactionSuccess
      {...visibleReceipt}
      title={undefined}
      amountLabel={say(visibleReceipt.amountLabel)}
      amount={say(visibleReceipt.amount)}
      description={say(visibleReceipt.description)}
      notice={visibleReceipt.notice && say(visibleReceipt.notice)}
      note={visibleReceipt.note && say(visibleReceipt.note)}
      close={closeTransaction}
    />
  ) : feedbackError && !preparingFailed ? (
    <div className="position-dialog-content">
      {/* A deposit that stopped part way: the stage it stopped at is marked. */}
      {depositTracker?.failed && <DepositSteps tracker={depositTracker} />}
      {actionProgress?.failed ? (
        // An action that stopped part way: its steps, the one it stopped at saying why.
        <ActionSteps
          progress={actionProgress}
          proofs={proofs}
          actions={failedActionButtons}
        />
      ) : feedbackError.startsWith("Collect your notes first") ? (
        // One proof spends at most two notes, and notes held by an
        // open order cannot back another: say so and offer the fix.
        <div className="notes-needed" role="alert">
          <strong>
            {t("This amount needs more notes than one action can use")}
          </strong>
          <p>
            {t(
              "Your {position} balance is held as several notes, like bills, and a send, swap or withdrawal uses up to two. Notes held by an open order can’t be used until it fills, expires or is cancelled.",
              { position: shownLabel(selected) },
            )}
          </p>
          <p>
            {t(
              "Combine its notes into one, then try again. Or choose a smaller amount.",
            )}
          </p>
          {
            <button
              type="button"
              className="button primary full-width"
              disabled={busy}
              onClick={() => {
                setError("");
                setReview(undefined);
                void combineNotes(source, false, reviewInPanel);
              }}
            >
              {t("Combine {position} notes", {
                position: shownLabel(selected),
              })}
            </button>
          }
        </div>
      ) : feedbackError === RELAYER_UNREACHABLE ? (
        // No wallet to send it and no relayer: both ways on, from the action's details again.
        <RelayerDownNotice
          failed
          connect={() => {
            setError("");
            setReview(undefined);
            connectWallet();
          }}
          again={() => {
            setError("");
            setReview(undefined);
          }}
        />
      ) : feedbackError.startsWith(MAKER_DID_NOT_SETTLE) ? (
        // Private quotes never fall back by themselves: Swap is one click.
        <MakerFailedNotice
          text={feedbackError}
          progress={rfq.progress}
          useSwap={swapOffered ? useSwapInstead : undefined}
          disabled={busy}
        />
      ) : (
        <p
          className="position-request-copy"
          role={isWalletNotice(feedbackError) ? "status" : "alert"}
        >
          {say(feedbackError)}
        </p>
      )}
      <button
        className="button secondary"
        onClick={() => {
          setError("");
          setReview(undefined);
        }}
      >
        {t("Back to details")}
      </button>
    </div>
  ) : review ? (
    <ActionReview
      key={review.paymentRecipient?.address}
      review={review}
      recipientName={review.paymentRecipient?.name}
      busy={busy}
      // Orders are submitted from the swap ticket's own button, and from the review where it
      // takes the ticket's place.
      confirm={review.execute && !review.publish ? confirmReview : undefined}
      submit={orderSubmit}
      progress={executingReview ? transactionProgress : undefined}
      failure={
        preparingFailed
          ? {
              text:
                feedbackError === RELAYER_DOWN && review.pending === en("Getting fee…")
                  ? t("Couldn’t get a fee quote. Nothing was submitted. Try again.")
                  : say(feedbackError),
              notice: isWalletNotice(feedbackError),
              retry: () => {
                setError("");
                preparedLast.current?.();
              },
              back: closeReview,
            }
          : undefined
      }
    />
  ) : busy ? (
    transactionProgress
  ) : assetYieldConversion ? (
    <AssetYieldEntry
      symbol={selected.symbol as TokenSymbol}
      decimals={selected.decimals}
      earn={startingYield}
      balance={balances[source]?.assets ?? 0n}
      amount={amount}
      setAmount={(value) => {
        setAmount(value);
        setConvertAll(false);
      }}
      max={() => {
        setAmount(
          formatUnits(balances[source]?.assets ?? 0n, selected.decimals),
        );
        setConvertAll(true);
      }}
      feeFromMax={convertAll && conversionMethod === "relayer"}
      hidden={hidden}
      needsWallet={conversionMethod === "wallet" && !connection}
      disabled={
        !session || (conversionMethod === "relayer" && !canRelayConversion)
      }
      submitLabel={
        conversionMethod === "wallet" && !connection
          ? t("Connect wallet")
          : undefined
      }
      submit={() =>
        conversionMethod === "wallet" && !connection
          ? connectWallet()
          : prepareReview(reviewOperation, false, operationDraft())
      }
    >
      {conversionRelayConfigured &&
        conversionMethod === "wallet" &&
        !connection && <RelayerDownNotice />}
      <SubmissionChoice
        value={conversionMethod}
        onChange={setConversionPreference}
        relayAvailable={conversionRelayConfigured}
        operation="convert"
        autoDisabled
      />
    </AssetYieldEntry>
  ) : fundsAction ? (
    <PositionFundsEntry
      action={fundsAction}
      config={config}
      position={selected}
      choose={(p, byHand) => {
        if (withdrawAll && p.id !== source) {
          setWithdrawAll(undefined);
          setAmount("");
        }
        setSource(p.id);
        if (byHand) setSendAuto(false);
      }}
      // A send starts from the position that holds the asset: the same mode while it holds any.
      pick={
        fundsAction === "send"
          ? (symbol) => {
              const own = sendFundsOf(symbol);
              const same = positions.find(
                (p) => p.symbol === symbol && p.mode === selected.mode,
              );
              const id = own && sendFrom(own, 0n, same?.id)?.id;
              return positions.find((p) => p.id === id);
            }
          : undefined
      }
      sendFunds={sendFunds}
      funds={balancesShown ? funds[source] : undefined}
      onActivity={() => navigate("activity")}
      onSendNow={sendWaitingNow}
      amount={amount}
      setAmount={(value, max) => {
        setAmount(value);
        if (fundsAction === "withdraw")
          setWithdrawAll(max ? source : undefined);
      }}
      withdrawAll={withdrawAll === source}
      recipient={recipient}
      setRecipient={setRecipient}
      recentDestinations={recentDestinations}
      rememberDestination={rememberDestination}
      walletAddress={connection?.address}
      walletProvider={connection?.signer.provider ?? undefined}
      walletEvents={connection?.walletEvents}
      networkSwitch={walletNetworkSwitch}
      useLocalWallet={
        isLocalConfig(config) && connection?.connector !== "local"
          ? selectFundedLocalWallet
          : undefined
      }
      unwrap={unwrapWeth}
      setUnwrap={setUnwrapWeth}
      payWithEth={payWithEth}
      setPayWithEth={setPayWithEth}
      walletName={connection?.name}
      submissionMethod={
        fundsAction === "deposit" ? depositMethod : fundsMethods[fundsAction]
      }
      relayConfigured={
        fundsAction === "deposit" ? assetSponsorship : fundsRelayConfigured
      }
      checkingSponsorship={
        fundsAction === "deposit" &&
        selected.symbol === "USDC" &&
        checkingSponsorship
      }
      depositRelayUnavailableDetail={
        wethDeposit && !canSponsorWeth
          ? checkedWeth
            ? t("Permit not possible with WETH")
            : t("Connect a wallet to check WETH approval.")
          : undefined
      }
      canSubmit={
        fundsAction === "deposit"
          ? depositMethod === "wallet" || canRelayDeposit
          : fundsMethods[fundsAction] === "wallet" ||
            (fundsAction === "send" ? canRelaySend : canRelayWithdraw)
      }
      chooseSubmission={(method) =>
        setFundsPreferences((previous) => ({
          ...previous,
          [fundsAction]: method,
        }))
      }
      // What the position can pay now: an open order's notes can't go into this.
      balance={
        balances[source] &&
        (fundsAction === "withdraw" ||
        (fundsAction === "send" && assetTransferAmount)
          ? freeFunds(funds[source])
          : balances[source].shares - sharesHeld(source))
      }
      held={
        fundsAction === "withdraw" ||
        (fundsAction === "send" && assetTransferAmount)
          ? funds[source]?.held
          : sharesHeld(source)
      }
      assetAmount={fundsAction === "send" && assetTransferAmount}
      shareDecimals={shareDecimals}
      opened={!!session}
      // Typing never waits for the account's sync; a review does.
      busy={busy || access.state === "opening-local"}
      open={unlock}
      connect={() => connectWallet()}
      review={() => prepareReview(reviewOperation, false, operationDraft())}
      sendMode={sendMode}
      setSendMode={(mode) => {
        setSendMode(mode);
        // A link's amount is in the asset, as its cap is.
        if (mode === "link") setAssetTransferAmount(true);
      }}
      known={known}
      depositAddress={
        <DepositFromExchange
          key={`${config.deploymentId}:${selected.symbol}:${session?.storageKey ?? "locked"}`}
          config={config}
          position={depositAddressPosition(config, selected.symbol)}
          vault={session?.vault}
          cache={session ?? undefined}
          signer={connection?.signer}
          openAccount={accountBusy ? undefined : unlock}
          connect={() => connectWallet()}
          onSwept={refreshQuietly}
        />
      }
      amountProblem={
        fundsAction === "send" && sendMode === "link" && amount
          ? linkCapError(selected.symbol as TokenSymbol, amount)
          : undefined
      }
      sendOptions={
        <SendOptions
          mode={sendMode}
          recipient={recipient}
          kind={sendKind}
          setKind={setSendKind}
          linkExpiry={linkExpiryChoice}
          setLinkExpiry={setLinkExpiryChoice}
          symbol={selected.symbol as TokenSymbol}
          disabled={accountBusy}
        />
      }
    />
  ) : null;
  /** The transaction flow in the Positions and notes panel, in the conversion ticket's place. */
  const transactionPanel = flowInPanel && (
    <section
      className="panel position-panel position-ticket position-flow"
      aria-labelledby="position-flow-title"
    >
      <div className="position-flow-head">
        <h2 id="position-flow-title">{say(transactionTitle)}</h2>
        {!(busy && !canDiscard && !reviewOpen) && (
          <button
            type="button"
            className="icon-button"
            aria-label={t("Close")}
            onClick={reviewOpen ? closeReview : closeTransaction}
          >
            <CloseLabel size={18} />
          </button>
        )}
      </div>
      {transactionBody}
    </section>
  );
  // A session can open before the recovery step is finished.
  const signup =
    page === "overview" &&
    !detailToken &&
    !landingDraft &&
    !linkedPayment &&
    !claim &&
    (firstVisit || (signupStarted && !!accountPanel));

  // Keep a saved wallet covered even if the native bridge is slow. A
  // restore can open a session before the user dismisses the final step.
  const ios = appShell && mac !== true;
  const phoneLocked =
    ios &&
    (savedLocked ||
      (!!access.session && signupStarted && accountPanel === "restore"));
  return (
    <AppShell
      accountScreen={phoneLocked ? "locked" : signup ? "signup" : undefined}
      config={config}
      page={page}
      held={bootHeld}
      faceIdPending={access.faceIdPending}
      asset={
        detailToken
          ? { symbol: detailToken.symbol, back: detail.back }
          : undefined
      }
      onRefresh={refreshOverview}
      onLock={session && !busy ? lockAccount : undefined}
      pages={trading.margin || trading.leverage ? trading.pages : pages}
      onNavigate={navigate}
      navigationLocked={busy && !busyNavigable}
      depositAction={
        access.session || access.state === "opening-local"
          ? "deposit"
          : savedLocked
            ? "unlock"
            : "create"
      }
      onDeposit={
        busy ||
        ((desktop || unlockOnPage) && page === "overview" && !access.session) ||
        (desktopSetup && (page === "overview" || page === "settings"))
          ? undefined
          : () => {
              if (
                page === "swap" &&
                !access.session &&
                access.state !== "opening-local"
              ) {
                // The header promises Create or Unlock. Leave the swap draft in place.
                if (savedLocked) unlock();
                else setAccountPanel("create");
              } else if (desktopSetup) {
                setAccountPanel("create");
              } else if (access.session || access.state === "opening-local") {
                goToDeposit();
              } else {
                openAction("deposit");
              }
            }
      }
      walletButton={
        appShell && desktop && !access.session ? null : walletButton
      }
      notifications={
        <NotificationsMenu
          session={session}
          checkPassword={() => setAccountPanel("check-password")}
          changePassword={() => setAccountPanel("change-password")}
          openBackup={() => setAccountPanel("backup")}
          payments={paymentAlerts.unread}
          viewPayments={viewPayments}
          dismissPayments={paymentAlerts.clear}
        />
      }
      celebration={celebration}
      accountNotice={
        needsRecovery &&
        !accountPanel &&
        !sepoliaClaim && (
          <RecoveryNotice
            urgent={protectFunds}
            open={() => setAccountPanel("recovery-file")}
            disabled={busy && !busyNavigable}
          />
        )
      }
      accountDock={
        <AccountDock
          config={config}
          access={access}
          returnToClaim={sepoliaClaim}
          lockScreen={phoneLocked}
          unlockOnPage={!signup && !phoneLocked && unlockOnPage}
          panel={
            phoneLocked && accountPanel !== "restore" ? "open" : accountPanel
          }
          setPanel={(panel) => {
            if (!panel) setSignupStarted(false);
            else if (phoneLocked && panel === "restore") setSignupStarted(true);
            setAccountPanel(panel);
          }}
          beforeMerge={() => setReview(undefined)}
          onOpened={(next) => {
            if (next === session) rebuildMerged(next);
          }}
        />
      }
    >
      <>
        <PaymentDocument
          target={{
            chainId: config.chainId,
            pool: config.pool,
            unlocked: !!wallet && !!access.session?.vault.access,
            busy: !!(
              busy ||
              syncing ||
              review ||
              completed ||
              claim ||
              linkedPayment ||
              actionDialog ||
              accountPanel ||
              appWalletPanel ||
              working.current
            ),
            receive: receiveLinked,
          }}
        />
        {paymentAlerts.notice && (
          <PaymentNotice
            payments={paymentAlerts.notice}
            openActivity={() => {
              paymentAlerts.clear();
              setActivityScope("mine");
              setActivityFilter("all");
              setActivityOpen(undefined);
              navigate("activity");
            }}
            dismiss={paymentAlerts.dismissNotice}
          />
        )}
        {collectNotice && (
          <AccountNotification
            message={say(collectNotice)}
            dismiss={() => setCollectNotice(undefined)}
          />
        )}
        {session && <HistoryNotice openSettings={() => navigate("settings")} />}
        {connection && config.sealPool && (
          <DeferredEth
            key={`${config.sealPool.pool}:${connection.address}`}
            signer={connection.signer}
            address={connection.address}
            pool={config.sealPool.pool}
            busy={busy}
            claim={() =>
              void run(
                async () => {
                  const tx = await (
                    await signer()
                  ).sendTransaction({
                    to: config.sealPool!.pool,
                    data: SEAL_POOL.encodeFunctionData("claim"),
                  });
                  await tx.wait();
                },
                false,
                en("Claiming ETH"),
                { needsNotes: false },
              )
            }
          />
        )}
        {detailToken && (
          <AssetPage
            symbol={detailToken.symbol}
            decimals={detailToken.decimals}
            total={detailPositions.reduce(
              (sum, p) => sum + (overviewBalances[p.id]?.assets ?? 0n),
              0n,
            )}
            earning={
              detailAave ? (overviewBalances[detailAave.id]?.assets ?? 0n) : 0n
            }
            pending={detailPositions.reduce(
              (sum, p) => sum + leavingOf(inFlightFunds[p.id]),
              0n,
            )}
            apy={aaveApy(detailAave)}
            rate={detailAave && formatAssetApy(aaveApy(detailAave))}
            network={networkName(config)}
            hidden={hidden}
            toggle={toggleBalance}
            busy={accountBusy || !balancesShown}
            canSwap={
              privateTokens.length > 1 &&
              !(panelPage === "swap" && (review || completed))
            }
            action={(kind) => {
              if (kind === "send")
                return quickPages.go("send", detailToken.symbol);
              if (kind === "swap") {
                navigate("swap", swapPositions(detailToken.symbol));
              } else selectAsset(kind, detailToken.symbol);
            }}
            convert={
              detailIdle && detailAave
                ? (earn) =>
                    startYieldConversion(
                      earn ? detailIdle : detailAave,
                      earn ? detailAave : detailIdle,
                    )
                : undefined
            }
          />
        )}
        {signup && (
          <AccountSignup
            disabled={accountBusy}
            viewPool={async (id) => {
              if (deploymentContext && id !== config.deploymentId)
                return deploymentContext.select(id, "pool-activity");
              setActivityScope("pool");
              navigate("activity");
            }}
            open={(panel) => {
              setSignupStarted(true);
              setAccountPanel(panel);
            }}
          />
        )}
        {!signup && unlockOnPage && (
          <LockedAccount
            handoffMessage={
              otherTab && feedbackError ? say(feedbackError) : undefined
            }
            config={config}
            access={access}
            disabled={accountBusy}
            open={unlock}
            openPanel={setAccountPanel}
          />
        )}
        {!signup && page === "overview" && !detailToken && !unlockOnPage && (
          <>
            <AccountOverview
              balance={accountBalance}
              margin={
                showMargin && (
                  <MarginOverview
                    book={marginSummary}
                    {...{ trading, hidden }}
                    navigate={marginLink.view}
                    disabled={busy}
                    refresh={marginBook.refresh}
                    refreshing={marginBook.loading}
                  />
                )
              }
              quickActions={
                (access.session || (firstVisit && !desktopSetup)) && (
                  <QuickActions
                    disabled={busy}
                    onAction={(action) => {
                      if (action !== "deposit") quickPages.go(action);
                      else if (access.session) goToDeposit();
                      // On first visit, create the account before depositing.
                      else openAction("deposit");
                    }}
                  />
                )
              }
              welcome={
                <>
                  {/* The balance already shows sync progress. Keep the asset list
                      and the Mac's full-width balance in place while it loads. */}
                  {/* Nothing to try the wallet with yet: test tokens come before a deposit. */}
                  {balancesShown &&
                    Object.values(overviewBalances).every(
                      (own) => !own?.assets,
                    ) &&
                    testTokens(true)}
                  {!((phoneOverview || desktop) && status.kind === "syncing") &&
                    statusCard}
                </>
              }
              orders={
                intentsAvailable && (session || ordersLoading)
                  ? intentBook(ordersLoading)
                  : undefined
              }
              growth={growth}
              assets={(growthToggle) =>
                accountOpening || signedOutOverview ? null : (
                  <AssetList
                    table
                    assets={config.tokens.map((token) => {
                      const own = positions.filter(
                        (p) => p.symbol === token.symbol,
                      );
                      const total = own.reduce(
                        (sum, p) =>
                          sum + (overviewBalances[p.id]?.assets ?? 0n),
                        0n,
                      );
                      const leaving = own.reduce(
                        (sum, p) => sum + leavingOf(inFlightFunds[p.id]),
                        0n,
                      );
                      const vault = aaveFor(token.symbol);
                      const earning = vault
                        ? (overviewBalances[vault.id]?.assets ?? 0n)
                        : 0n;
                      const idle =
                        vault && idleFor(vault) && total > earning
                          ? total - earning
                          : 0n;
                      return {
                        symbol: token.symbol,
                        balance: Number(formatUnits(total, token.decimals)),
                        rate: formatAssetApy(
                          blendedAssetApy(total, earning, aaveApy(vault)),
                          "net APY",
                        ),
                        idle: Number(formatUnits(idle, token.decimals)),
                        earning: earning > 0n && idle === 0n,
                        pending: leaving
                          ? Number(formatUnits(leaving, token.decimals))
                          : undefined,
                      };
                    })}
                    onEarn={(symbol) => {
                      if (busy) return;
                      const aave = aaveFor(symbol);
                      const idleVault = aave && idleFor(aave);
                      if (aave && idleVault)
                        startYieldConversion(idleVault, aave, true);
                    }}
                    holdingsOnly
                    compact
                    hidden={hidden}
                    unavailable={!balancesShown && !balancesLoading}
                    unavailableLabel={
                      access.session
                        ? t("Your balances haven’t loaded.")
                        : t("Assets you deposit will appear here.")
                    }
                    loading={balancesLoading}
                    onSelect={(symbol) => {
                      if (!busy) detail.open(symbol);
                    }}
                    onAction={selectAsset}
                    heading={t("Your assets")}
                    headerAction={
                      <>
                        {refreshOverview && (
                          <RefreshBalances
                            busy={busy}
                            refreshing={refreshing || balancesLoading}
                            onRefresh={refreshOverview}
                          />
                        )}
                        {growthToggle}
                      </>
                    }
                  />
                )
              }
              activity={
                access.session ? (
                  activity(4)
                ) : accountOpening || signedOutOverview ? null : (
                  <ActivityPanel title={t("Recent activity")}>
                    <p className="empty-assets">
                      {t(
                        "Your deposits, swaps and transfers will appear here.",
                      )}
                    </p>
                  </ActivityPanel>
                )
              }
            />
            {ownerBreakdown}
            {access.session && (
              <details
                className="overview-details"
                onToggle={(event) => {
                  if (
                    !event.currentTarget.open ||
                    actionDialog ||
                    actionModal ||
                    busy
                  )
                    return;
                  chooseConversionDestination(selected);
                  selectOperation("convert");
                }}
              >
                <summary>
                  <span>{t("Positions and notes")}</span>
                  {splitTotals && (
                    <span
                      className="overview-details-totals"
                      data-testid="idle-aave-summary"
                    >
                      {splitTotals}
                    </span>
                  )}
                </summary>
                <div className="position-workspace">
                  <div className="position-workspace-main">
                    <IdleAaveBalances
                      split={split}
                      hidden={hidden}
                      shown={balancesShown}
                    />
                    {overviewNotes}
                  </div>
                  {transactionPanel ||
                    (session
                      ? !assetYieldConversion && conversionTicket
                      : accountNeeded(
                          t("Move funds into Aave"),
                          t(
                            "Open your account to convert between idle and yield positions.",
                          ),
                        ))}
                </div>
              </details>
            )}
          </>
        )}
        {(page === "margin" || page === "leverage") && trading[page] && (
          <LiveMargin
            key={`${config.deploymentId}:${page}:${session?.storageKey}:${connection?.address}`}
            {...marginOwner}
            history={marginHistory}
            target={marginLink.target}
            loop={page === "leverage"}
            hidden={hidden}
            wallet={wallet}
            signer={signer}
            // Position review owns the progress and the USDC confirmation.
            // A second dock panel would cover the fee prompt on small screens.
            run={(action, sync) =>
              run(action, sync, "", {
                needsNotes: sync,
                quietWalletRejection: true,
              })
            }
            progress={busy && message ? say(message) : undefined}
            busy={busy || walletConnecting || accountOpening}
            connect={() => connectWallet()}
            unlock={() =>
              savedCount || appCopies ? unlock() : setAccountPanel("create")
            }
            deposit={depositProceeds}
          />
        )}
        {page === "swap" && (
          <>
            <PositionSwapTicket
              draft={ticketInputs}
              initialInputs={fundingDraft?.inputs}
              config={config}
              prices={prices}
              sell={selected}
              buy={target}
              defaultToBalances={
                !lastSwap && !review && !completed && !followedSwap
              }
              select={(sell, buy, reason) => {
                if (reason === "choose")
                  setLastSwap({ sell: sell.id, buy: buy.id });
                setSource(sell.id);
                setDestination(buy.id);
                setReview(undefined);
              }}
              amount={amount}
              setAmount={setAmount}
              mode={orderType}
              setMode={setOrderType}
              // Less what open orders hold, so a new order never counts on it.
              balance={balancesShown ? tradable(source) : undefined}
              heldByOrders={
                session
                  ? Object.fromEntries(
                      Object.keys(balances).map((id) => [id, heldByOrders(id)]),
                    )
                  : undefined
              }
              holdingOrders={
                session
                  ? Object.fromEntries(
                      positions.map((p) => [p.id, funds[p.id].orders]),
                    )
                  : undefined
              }
              cancelOrder={setCancelling}
              inFlight={balancesShown ? inFlightHolds : undefined}
              openActivity={() => navigate("activity")}
              sendNow={sendWaitingNow}
              balances={
                balancesShown
                  ? Object.fromEntries(
                      Object.keys(balances).map((id) => [id, tradable(id)]),
                    )
                  : undefined
              }
              // Typing never waits for the account's sync, nor for a sync or an open run as a job
              // (an unlock): a review does (`prepareReview`).
              busy={
                (busy && !busyNavigable) || access.state === "opening-local"
              }
              waiting={busyReason}
              opened={!!session}
              open={unlock}
              // Without an account, a market quote still previews the swap.
              marketAvailable={swapOffered}
              relayAvailable={relayAvailable}
              expiry={expiry}
              setExpiry={(value) => {
                setExpiry(value);
                setReview(undefined);
              }}
              review={(minimum, estimate, solverGas, belowMarket) =>
                prepareReview(
                  () =>
                    reviewOperation(minimum, estimate, solverGas, belowMarket),
                  false,
                  operationDraft(minimum),
                )
              }
              onEdit={() => setReview(undefined)}
              // Read-only, from the free notes' values: never more than the amounts they allow.
              proofAdvice={
                session && wallet && (positionRelayConfigured || connection)
                  ? (id, assets, market) => {
                      if (!market && !connection) return undefined;
                      const entry = balances[id];
                      if (!entry?.shares || !entry.assets) return undefined;
                      const notes = wallet.freeNotes(id);
                      const exposed = wallet.rfqExposedNotes(id);
                      if (
                        !splitsFirst(
                          notes,
                          (assets * entry.shares) / entry.assets,
                          exposed,
                          market,
                        )
                      )
                        return undefined;
                      return {
                        use: oneProofAmount({
                          notes,
                          exposed,
                          market,
                          amount: assets,
                          decimals:
                            positions.find((p) => p.id === id)?.decimals ?? 18,
                          ratio: entry,
                          balance: tradable(id),
                        }),
                      };
                    }
                  : undefined
              }
              relayFee={
                session && wallet && relaySpends ? swapRelayFee : undefined
              }
              reviewing={Boolean(orderSubmit)}
              followedSwap={actionModal ? followedSwap : undefined}
              darkPool={
                rfq.offered
                  ? {
                      loaded: rfq.loaded,
                      makers: rfq.makers,
                      account: Boolean(session && wallet),
                      asking: rfq.asking,
                      result: rfq.result,
                      selected: rfq.selected,
                      pick: rfq.pick,
                      // A renewal (the reviewed quote ran out) asks the same makers again.
                      askAgain: executingReview
                        ? undefined
                        : (renew) => {
                            setReview(undefined);
                            rfq.askAgain(renew);
                          },
                      openMakers: () => {
                        setReview(undefined);
                        rfq.setMakersOpen(true);
                      },
                      useSwap: swapOffered ? useSwapInstead : undefined,
                      fee: relayFeeText,
                    }
                  : undefined
              }
              book={(base, quote) => ({
                book: bookFromOrders(publicBook.orders, base, quote),
                note:
                  publicBook.status === "off"
                    ? t("The order hub is not configured for this deployment.")
                    : publicBook.status === "error"
                      ? t(
                          "The intent service isn’t responding, so orders can’t be placed or filled until it’s back. Retrying.",
                        )
                      : publicBook.status === "loading"
                        ? t("Loading open orders…")
                        : t(
                            "Open orders from the public order hub, priced at what a fill would credit now. Your orders are marked.",
                          ),
              })}
              ordersCount={
                intentRows.filter((row) => row.status === "open").length
              }
              orders={intentBook()}
            />
            {rfq.makersOpen && !actionModal && (
              <RfqMakersPanel
                makers={rfq.makers}
                positions={positions}
                refusals={rfq.refusals}
                choice={rfq.choice}
                onChoice={rfq.setChoice}
                close={() => rfq.setMakersOpen(false)}
              />
            )}
          </>
        )}
        {page === "shield" && (
          <ShieldPage
            initialAction={quickPages.shieldAction}
            focusDeposit={focusDeposit}
            tokens={privateTokens}
            shielded={balancesShown ? shieldedBalances : {}}
            hideBalance={hidden}
            wallet={walletDeposits}
            walletStatus={walletBalanceStatus}
            useLocalWallet={
              isLocalConfig(config) && connection?.connector !== "local"
                ? selectFundedLocalWallet
                : undefined
            }
            connectWallet={() => connectWallet()}
            networkSwitch={walletNetworkSwitch}
            walletEth={depositsEth}
            walletLimit={walletLimit}
            depositEarnsYield={(symbol) => Boolean(aaveFor(symbol))}
            checkingSponsorship={checkingSponsorship}
            prices={prices}
            events={poolHistory.all}
            eventsStatus={poolHistory.status}
            arrivals={noteArrivals}
            now={Date.now()}
            destinations={
              connection
                ? [
                    {
                      address: connection.address,
                      label: connection.name ?? t("Connected wallet"),
                    },
                  ]
                : []
            }
            recentDestinations={recentDestinations}
            rememberDestination={rememberDestination}
            chainId={config.chainId}
            disabled={busy}
            onDeposit={(symbol, value) => {
              // Deposits earn by default: into the Aave position when there is one.
              const target =
                aaveFor(symbol) ?? positions.find((p) => p.symbol === symbol);
              openAction("deposit");
              if (target) setSource(target.id);
              setAmount(value);
              setAutoReview(true);
            }}
            depositAddress={(symbol) => (
              <DepositFromExchange
                key={`${config.deploymentId}:${symbol}:${session?.storageKey ?? "locked"}`}
                config={config}
                position={depositAddressPosition(config, symbol)}
                vault={session?.vault}
                cache={session ?? undefined}
                signer={connection?.signer}
                openAccount={accountBusy ? undefined : unlock}
                connect={() => connectWallet()}
                onSwept={refreshQuietly}
              />
            )}
            funds={fundsBySymbol}
            onCancelOrder={setCancelling}
            onActivity={() => navigate("activity")}
            onSendNow={sendWaitingNow}
            onWithdraw={(symbol, value, to, position, all) => {
              const from =
                positions.find((p) => p.id === position) ??
                sourceFor(symbol, value);
              // Back to details returns to the token input on Shield.
              selectOperation("withdraw");
              setCompleted(undefined);
              setActionDialog(undefined);
              setWithdrawAll(all ? from?.id : undefined);
              if (from) setSource(from.id);
              setAmount(value);
              setRecipient(to);
              setAutoReview(true);
            }}
          />
        )}
        {page === "notes" && (
          <TransfersPage
            key={session?.storageKey ?? "closed"}
            initialTab={quickPages.transfersTab}
            initialAsset={quickPages.transferAsset}
            tokens={privateTokens}
            balances={balancesShown ? shieldedBalances : {}}
            balancesLoaded={balancesShown}
            prices={prices}
            hideBalance={hidden}
            recipient={{
              kind: "address",
              placeholder: "SEAL_…",
              validate: (value) =>
                contactAddressProblem(value, config.chainId) ??
                sandboxAddressProblem(value),
            }}
            locked={
              session || accountOpening
                ? undefined
                : {
                    // Local unlock can finish before the transfer wallet is ready.
                    label:
                      ios && access.session
                        ? syncing
                          ? t("Syncing balances…")
                          : t("Refresh balances")
                        : t("Open account to send"),
                    balanceLabel: ios ? undefined : t("Private balance locked"),
                    onClick: unlock,
                  }
            }
            disabled={busy || accountBusy}
            transfers={transferRows}
            known={known}
            addressBook={
              session && {
                contacts,
                recent: recentRecipients(
                  session.vault.activity,
                  config.chainId,
                ),
                chainId: config.chainId,
                onSave: saveRecipientContact,
              }
            }
            onEdit={editSend}
            sendMode={{
              value: sendMode,
              onChange: (mode) => {
                setSendMode(mode);
                setError("");
                editSend();
              },
            }}
            sendOptions={(to, symbol) => (
              <SendOptions
                mode={sendMode}
                recipient={to}
                kind={sendKind}
                setKind={(kind) => {
                  setSendKind(kind);
                  editSend();
                }}
                linkExpiry={linkExpiryChoice}
                setLinkExpiry={(expiry) => {
                  setLinkExpiryChoice(expiry);
                  editSend();
                }}
                symbol={symbol}
                disabled={busy || accountBusy}
              />
            )}
            submission={
              <>
                {/* The wallet would send it, as the relayer is down, and none is connected. */}
                {fundsRelayConfigured &&
                  fundsMethods.send === "wallet" &&
                  !connection && (
                    <RelayerDownNotice connect={() => connectWallet()} />
                  )}
                <SubmissionChoice
                  value={fundsMethods.send}
                  onChange={(method) => {
                    setFundsPreferences((previous) => ({
                      ...previous,
                      send: method,
                    }));
                    editSend();
                  }}
                  relayAvailable={fundsRelayConfigured}
                  operation="transfer"
                  disabled={busy || accountBusy}
                  autoDisabled
                />
              </>
            }
            amountProblem={(symbol, value) =>
              sendMode === "link" ? linkCapError(symbol, value) : undefined
            }
            note={
              sendMode === "link"
                ? t(
                    "Anyone with the link can claim it. Cancel it any time before then.",
                  )
                : t(
                    "Public: only that a private payment happened. Amount, asset and both sides stay private.",
                  )
            }
            receive={
              <>
                {privateAddress && (
                  <div className="transfer-receive-address">
                    <SealAddressChip
                      address={privateAddress}
                      name={t("Main address")}
                      size={32}
                    />
                    <CopyButton
                      text={privateAddress}
                      label={t("Copy my address")}
                      className="button secondary small-button"
                    />
                    <ShareButton
                      text={privateAddress}
                      label={t("Share")}
                      className="button secondary small-button transfer-receive-share"
                    />
                  </div>
                )}
                <div className="transfer-receive-actions">
                  <button
                    className="button primary"
                    onClick={() => openAction("address")}
                  >
                    <QrCode size={16} aria-hidden="true" />{" "}
                    {t("My private address")}
                  </button>
                  {privateAddress && (
                    <>
                      <button
                        className="button secondary"
                        onClick={() => openAction("request")}
                      >
                        <Link2 size={16} aria-hidden="true" />{" "}
                        {t("Request payment")}
                      </button>
                    </>
                  )}
                  <button
                    className="button secondary"
                    onClick={() => openAction("receive")}
                  >
                    {t("Open a transfer")}{" "}
                    <ArrowRight size={16} aria-hidden="true" />
                  </button>
                </div>
                <p className="shield-note">
                  {t(
                    "Share your address to get paid. Payments arrive by themselves; open a transfer only if the sender gave you a link or a file.",
                  )}
                </p>
              </>
            }
            empty={
              session ? undefined : (
                <p className="shield-empty">
                  {t(
                    "Open your account to see the transfers you sent and received.",
                  )}{" "}
                  <button
                    type="button"
                    className="text-button"
                    disabled={accountBusy}
                    onClick={unlock}
                  >
                    {t("Open account")}{" "}
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                </p>
              )
            }
            funds={fundsBySymbol}
            onCancelOrder={setCancelling}
            onActivity={() => navigate("activity")}
            onSendNow={sendWaitingNow}
            severalAsked={severalAsked}
            several={
              groupRoute && wallet
                ? (start, close) => {
                    const host = groupHost(start.symbol, start.position);
                    return host ? (
                      <GroupSend
                        key={`${start.symbol}:${start.position ?? ""}`}
                        host={host}
                        start={start}
                        disabled={busy || accountBusy}
                        close={close}
                      />
                    ) : undefined;
                  }
                : undefined
            }
            onSend={(symbol, value, to, position) => {
              const from =
                positions.find((p) => p.id === position) ??
                sourceFor(symbol, value);
              // The card is the send's only form: the dock beside it shows just the review.
              selectOperation("send");
              setActionDialog(undefined);
              if (from) setSource(from.id);
              // The card's amount is in the asset; the review works out the shares.
              setAssetTransferAmount(true);
              setAmount(value);
              setRecipient(to);
              setAutoReview(true);
            }}
          >
            {ownerBreakdown}
            {autoCollect.running && (
              <AutoCollectStatus progress={actionProgress} proofs={proofs} />
            )}
            {collectionControls}
          </TransfersPage>
        )}
        {page === "activity" && (
          <>
            {privacySummary}
            {activity(25)}
            {sentPayments}
          </>
        )}
        {page === "pool" && (
          <PoolOverview
            stats={!appShell}
            balance={
              <PoolBalanceCard
                key={config.deploymentId}
                config={config}
                assetCount={poolAssets.length}
                markets={markets}
                prices={prices}
                refreshPrices={refreshPrices}
              />
            }
            caption={t("Vault balances")}
            rows={poolAssets.map(({ token, idleWeth }) => ({
              symbol: token.symbol,
              idleWeth,
              value: positions
                .filter((position) => position.symbol === token.symbol)
                .every(
                  (position) =>
                    markets.vaults[position.id]?.assets !== undefined,
                )
                ? formatAssetUnits(
                    Number(
                      formatUnits(
                        assetBalance(token.symbol, true),
                        token.decimals,
                      ),
                    ),
                    token.symbol as TokenSymbol,
                  )
                : "—",
              rate: formatAssetApy(aaveApy(aaveFor(token.symbol))),
            }))}
            note={t(
              "Balances are read from the selected pool. Displayed Aave yields are variable; SEAL takes no fee on them.",
            )}
          >
            <section className={`pool-vaults${vaultsOpen ? " is-open" : ""}`}>
              <button
                type="button"
                className="pool-vaults-toggle"
                aria-expanded={vaultsOpen}
                onClick={() => setVaultsOpen(!vaultsOpen)}
              >
                <span>
                  <strong>{t("Idle and Aave vaults")}</strong>
                  <small>
                    {t(
                      "How each asset's pool balance splits between idle and Aave.",
                    )}
                  </small>
                </span>
                <ChevronDown size={18} aria-hidden="true" />
              </button>
              {vaultsOpen && (
                <div className="pool-vaults-body">{vaults("pool")}</div>
              )}
            </section>
          </PoolOverview>
        )}
        {page === "relayers" && <RelayersPage config={config} />}
        {page === "status" && <StatusPage config={config} />}
        {page === "gas" && <GasStationPage config={config} />}
        {page === "aml" && (
          <AmlPage
            config={config}
            session={access.session ?? undefined}
            account={
              access.session
                ? "open"
                : access.accounts.length
                  ? "locked"
                  : "none"
            }
            busy={accountBusy}
            onUnlock={unlock}
            onOpenAccount={() => setAccountPanel("open")}
          />
        )}
        {page === "settings" && (
          // Your experience first, then fees, then data sources, account
          // access and testnet tools. The sandbox-only sections never render
          // here, and the live app has no Dev section.
          <SettingsPage>
            <AccountPreferences
              sandbox={false}
              switchDisabled={busy || accountBusy}
              theme={theme}
              setTheme={setTheme}
              celebration={celebration}
              setCelebration={setCelebration}
            />
            <TradingSettings trading={trading} />
            <ProtocolFeesPanel config={config} />
            <RelayerDashboardPanel config={config} />
            <PriceSettings />
            <RpcSettings config={config} locked={busy} />
            {accountSettings}
            <ClearAccountData
              accounts={access.accounts}
              saveBackup={
                access.session?.vault.access
                  ? () => downloadAccountFile(access.session!)
                  : undefined
              }
              clear={access.clear}
            />
            {pendingActions}
            {testTokens(false)}
            {mockMarkets && config.chainId === 11155111 && !config.local && (
              <PositionTestTokens
                key={connection?.address}
                config={config}
                walletAddress={connection?.address}
                busy={busy}
                connect={() => connectWallet()}
                signer={signer}
                run={(action, title) => run(action, false, title)}
                progress={setMessage}
              />
            )}
            {!mockMarkets && mintableSepolia && (
              <section
                className="panel position-panel"
                aria-labelledby="sepolia-test-tokens"
              >
                <h2 id="sepolia-test-tokens">{t("Test tokens")}</h2>
                <p>
                  {t(
                    "This pool uses issuer test tokens. Switch to the current Sepolia pool to mint test assets.",
                  )}
                </p>
                <a
                  className="button secondary"
                  href="/?network=sepolia&page=settings"
                >
                  {t("Open Sepolia test tokens")}
                </a>
              </section>
            )}
            <AdvancedProofBenchmarks>
              <RelayerSettings config={config} locked={busy} />
              <GasStationRpcSettings config={config} />
            </AdvancedProofBenchmarks>
            <EthereumWalletsSettings
              session={access.session}
              manage={
                appShell && walletSession && !busy && !walletConnecting
                  ? () => setAppWalletPanel(true)
                  : undefined
              }
              connection={connection?.address}
              connectFor={(address) => {
                if (!walletSession || busy || walletConnecting) return;
                const wallet = appWallets.find(
                  (item) =>
                    item.address.toLowerCase() === address.toLowerCase(),
                );
                if (wallet) return () => connectWallet(wallet.injected);
              }}
            />
            <AboutPanel />
          </SettingsPage>
        )}
      </>
      {actionModal && !flowInPanel && (
        <Modal
          active={
            Boolean(actionDialog) || panelPage !== "swap" || page === "swap"
          }
          compact
          stable
          fitContent={!visibleReceipt || !!followedSwap}
          title={say(transactionTitle)}
          close={reviewOpen ? closeReview : closeTransaction}
          locked={busy && !canDiscard && !reviewOpen}
          actions={
            editingFunds
              ? {
                  value: editingFunds,
                  onChange: (action) =>
                    action === "swap" ? navigate("swap") : openAction(action),
                }
              : undefined
          }
          smoothHeight={swapStatusPanel}
          className={`account-dialog transaction-modal position-action-modal ${swapStatusPanel ? "swap-status-panel" : ""} ${page === "notes" ? "transfer-panel" : ""} ${fundsAction === "deposit" ? "deposit-modal" : ""} ${assetYieldConversion ? "asset-yield-transaction" : ""} ${
            visibleReceipt && !followedSwap
              ? "transaction-complete"
              : "funds-modal"
          }`}
        >
          {transactionBody}
        </Modal>
      )}
      {receiveModal && (
        <PositionReceiveDialog
          key={actionDialog}
          address={privateAddress || undefined}
          addresses={
            privateAddress && (
              <ReceiveAddresses
                main={privateAddress}
                owners={owners.owners}
                positions={positions}
                hidden={hidden}
                busy={accountBusy}
                autoMove={owners.autoMove}
                autoMoveAvailable={relayDirect}
                moving={owners.moving}
                setAutoMove={(on) => void owners.setAutoMove(on)}
                move={(index) => {
                  setActionDialog(undefined);
                  moveFromAddress(index);
                }}
                archive={owners.archive}
                restore={owners.restore}
                returned={owners.returned}
                dismissReturned={owners.dismissReturned}
              />
            )
          }
          initialTab={actionDialog === "address" ? "address" : "payment"}
          file={receivedFile}
          onImport={receivePaymentFile}
          onPaste={receivePayment}
          onRequest={() => openAction("request")}
          busy={accountBusy}
          progress={busy && progressTitle ? transactionProgress : undefined}
          error={feedbackError}
          dismissError={() => setError("")}
          open={unlock}
          close={() => {
            setError("");
            setActionDialog(undefined);
          }}
        />
      )}
      {actionDialog === "request" && privateAddress && (
        <PositionPaymentRequest
          config={config}
          recipient={privateAddress}
          close={() => setActionDialog(undefined)}
        />
      )}
      {/* A background read must not cover setup or the balance status. */}
      {!actionModal &&
        !receiveModal &&
        !inlineSyncError &&
        !otherTab &&
        (!accountPanel || typeof requestError === "string") &&
        (feedbackError || (busy && progressTitle)) && (
          <Modal
            compact
            stable={false}
            title={feedbackError ? t("Request status") : say(progressTitle)}
            className="position-request-dialog"
            close={() => {
              setProgressTitle("");
              setError("");
              setDismissedAccessError(access.error);
            }}
          >
            <div className="position-dialog-content">
              {feedbackError ? (
                <p
                  className="position-request-copy"
                  role={isWalletNotice(feedbackError) ? "status" : "alert"}
                >
                  {say(feedbackError)}
                </p>
              ) : (
                transactionProgress
              )}
              {!access.session && feedbackError && access.error && (
                <>
                  <button
                    className="button primary"
                    onClick={() => {
                      setDismissedAccessError(access.error);
                      retrySavedAccess();
                    }}
                  >
                    {t("Retry saved access")}
                  </button>
                  <button
                    className="button secondary"
                    onClick={() => {
                      setDismissedAccessError(access.error);
                      setAccountPanel("restore");
                    }}
                  >
                    {t("Restore from file")}
                  </button>
                </>
              )}
            </div>
          </Modal>
        )}
      {claim && !actionModal && !receiveModal && !otherTab && (
        <ClaimLinkPanel
          amount={claim.amount && say(claim.amount)}
          expired={Date.now() >= (claim.link.expiresAt ?? Infinity)}
          hasAccount={access.accounts.length > 0}
          accountOpen={Boolean(session && wallet)}
          busy={busy || access.state === "opening-local"}
          // Opening or syncing the account holds it, and a review can't start meanwhile: Claim
          // stays pressable and waits for it (`claimQueued`). Moving money still blocks it.
          syncing={(busy && busyNavigable) || access.state === "opening-local"}
          waiting={busyReason}
          error={claim.error && say(claim.error)}
          // The relayer claims it when it serves transfers; a wallet only when it doesn't.
          needsWallet={!relaySpends && !connection}
          // Connecting a wallet doesn't wait for the sync; the claim's review does, by itself.
          claim={() =>
            !relaySpends && !connection ? connectWallet() : claimPendingLink()
          }
          createAccount={() => setAccountPanel("create")}
          openAccount={unlock}
          close={() => {
            try {
              sessionStorage.removeItem(CLAIM_KEY);
            } catch {
              /* Nothing kept. */
            }
            setClaim(undefined);
          }}
        />
      )}
      {AppWalletPanel && appWalletPanel && (
        <Suspense fallback={null}>
          <AppWalletPanel
            config={config}
            session={walletSession}
            hasAccount={access.accounts.length > 0 || !!appCopies}
            wallets={appWallets}
            connectedId={connection?.providerId}
            onAdded={(wallet) => {
              const open = openAppWallets.current.byId;
              open.get(wallet.injected.id)?.injected.provider.close();
              open.set(wallet.injected.id, wallet);
              setAppWallets((list) => [
                ...list.filter((old) => old.address !== wallet.address),
                wallet,
              ]);
              setWalletRevision((revision) => revision + 1);
              setAppWalletPanel(false);
              connectWallet(wallet.injected);
            }}
            onConnect={(wallet) => {
              setAppWalletPanel(false);
              connectWallet(wallet.injected);
            }}
            onRemoved={(wallet) => {
              wallet.injected.provider.close();
              openAppWallets.current.byId.delete(wallet.injected.id);
              setAppWallets((list) => list.filter((old) => old !== wallet));
              setWalletRevision((revision) => revision + 1);
              if (connection?.providerId === wallet.injected.id)
                void disconnect();
            }}
            openAccount={() => {
              setAppWalletPanel(false);
              if (access.accounts.length > 0 || appCopies) unlock();
              else setAccountPanel("create");
            }}
            close={() => setAppWalletPanel(false)}
          />
        </Suspense>
      )}
      {cancelling &&
        (() => {
          const row = intentRows.find((item) => item.id === cancelling);
          if (!row) return null;
          const expires = new Date(
            Number(row.terms.expiresAt) * 1000,
          ).toLocaleString(dateLocale(), {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          });
          return (
            <Modal
              title={t("Cancel order")}
              close={() => setCancelling(undefined)}
            >
              <div className="cancel-order">
                <div className="cancel-order-option">
                  <Clock3 size={18} aria-hidden="true" />
                  <div>
                    <strong>{t("Let it expire · free")}</strong>
                    <p>
                      {t(
                        "It stops being fillable on {date}. Nothing to sign or pay, and your funds stay available until then.",
                        { date: expires },
                      )}
                    </p>
                  </div>
                </div>
                <div className="cancel-order-option">
                  <WalletIcon size={18} aria-hidden="true" />
                  <div>
                    <strong>
                      {t("Cancel now with your wallet · pays gas")}
                    </strong>
                    <p>
                      {t(
                        "Your wallet sends the cancellation and pays the {network} network fee. Its address becomes public as the one that cancelled this order.",
                        { network: reviewNetwork },
                      )}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="button primary full-width"
                  onClick={() => setCancelling(undefined)}
                >
                  {t("Let it expire")}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setCancelling(undefined);
                    void run(
                      async () => {
                        await wallet!.cancelIntent(await signer(), row.id);
                      },
                      true,
                      en("Cancelling order"),
                    );
                  }}
                >
                  {t("Cancel with wallet now")}
                </button>
              </div>
            </Modal>
          );
        })()}
      <BackupReminder
        session={session ?? null}
        openBackup={() => setAccountPanel("backup")}
      />
    </AppShell>
  );
}
