import { en, plural, say, t } from "../../../shared/i18n/core";
import {
  AccountOverview,
  AccountWelcome,
  ActivityPanel,
  PoolOverview,
  ViewActivity,
} from "../components/AccountSurfaces";
import { PaymentDocument } from "../components/PaymentDocument";
import { AssetPage, useAssetPage } from "../components/AssetPage";
import { QuickActions, useQuickActionPages } from "../components/QuickActions";
import { DemoNotifications } from "./DemoNotifications";
import { DemoLimitOrders, DemoLimitOrderDialog } from "./DemoLimitOrders";
import { readLandingDraft } from "../landing-draft";
import {
  isAccountAction,
  type AccountAction,
} from "../../../shared/ActionCard";
import { decimalUnits } from "../number-format";
import { ASSETS } from "../assets";
import { preferredSwapToken } from "../swap-asset";
import { bookFromOrders, exampleBook } from "../components/trade/order-book";
import { demoOrderStatus } from "./limit-orders";
import { useTradingMarket } from "./use-trading-market";
import { demoMarginPositions } from "./margin";
import {
  MarginOverview,
  overviewPositions,
  useMarginTarget,
} from "../margin/MarginOverview";
import {
  ShieldPage,
  useShieldDepositFocus,
} from "../components/shield/ShieldPage";
import { demoPoolHistory } from "./shield-history";
import { DEMO_WALLETS } from "./demo-wallets";
import { AccountNotification } from "../components/AccountNotification";

import {
  demoAccountKey,
  newDemoAccount,
  parseDemoAccount,
  readDemoAccount,
  saveDemoAccount,
} from "./account-cache";
import { playPaymentSound, usePaymentSounds } from "../payment-sounds";
import {
  DEMO_SYMBOLS,
  demoPairs,
  demoUnits,
  demoValue,
  withDemoEth,
} from "./markets";
import {
  lazy,
  Suspense,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { ArrowRight, Eye, EyeOff } from "lucide-react";
import { ConnectWalletButton } from "../components/ConnectedWalletButton";
import { useTradingSettings } from "../components/TradingSettings";
import { AppShell } from "../components/AppShell";
import { BalanceCard } from "../components/BalanceCard";
import { portfolioYield as valueTotalPortfolio } from "../portfolio-yield";
import { blendedAssetApy } from "../asset-yield";
import { appShell, iPhoneApp } from "../platform/shell";
import { AccountAvatar } from "../components/account/AccountAvatar";
import { AssetList, RefreshBalances } from "../components/AssetList";
import { DemoAssetYieldConversion } from "./DemoAssetYieldConversion";
import { DemoDepositAddress } from "./DemoDepositAddress";
import { deferred } from "../components/deferred";
import { PendingContent } from "../components/PendingContent";
const GrowthPanel = deferred<
  ComponentProps<typeof import("../components/GrowthPanel").GrowthPanel>
>(
  () =>
    import("../components/GrowthPanel").then((module) => ({
      default: module.GrowthPanel,
    })),
  en("Loading growth projection…"),
);
import type { SwapDraft } from "../components/SwapPage";
// The swap page loads its contract clients (ethers providers and wallets) on
// first visit instead of with the preview entry.
const PreviewSettingsPage = deferred<
  ComponentProps<typeof import("./PreviewSettingsPage").PreviewSettingsPage>
>(
  () =>
    import("./PreviewSettingsPage").then((m) => ({
      default: m.PreviewSettingsPage,
    })),
  en("Loading settings…"),
);
const SwapPage = deferred<
  ComponentProps<typeof import("../components/SwapPage").SwapPage>
>(
  () => import("../components/SwapPage").then((m) => ({ default: m.SwapPage })),
  en("Loading swap…"),
);
import type { Page } from "../components/navigation";
import { useTheme } from "../use-theme";
import { apyFromApr, money } from "../math";
import type { Config, TokenConfig } from "../types";
import type { WalletLink } from "../wallet-connection";
import type { DemoTokenSymbol as TokenSymbol } from "./demo";
import {
  applyDemoOperation,
  DEMO_DELAY,
  readDemoLink,
  readDemoRequest,
  type DemoOperation,
  type DemoRequest,
} from "./demo";
import { usePreviewRates } from "./use-preview-rates";
import { SandboxRateNotice } from "./SandboxRateNotice";
import { useDemoBalance } from "./use-demo-balance";
import { useDemoSync } from "./use-demo-sync";
import { DemoPositionsSection } from "./DemoPositionsSection";
import {
  combineDemoNotes,
  demoPositions,
  followDemoNotes,
  type DemoPositionKey,
} from "./demo-notes";
import { RATE_FRESH_AGE } from "./rate-cache";
import {
  SANDBOX_FALLBACK_APR,
  sandboxPortfolioYield,
  sandboxRate,
} from "./sandbox-yield";
import { ActivityView } from "./ActivityView";
import type { DemoDraft, PreviewDialogKind } from "./PreviewDialog";
import { sandboxAddress } from "./demo-addresses";
import { canonicalContactAddress } from "../contacts";
import { DemoProvingContext, useDemoProving } from "./use-demo-proving";
import { useProofWarmup } from "../use-proof-warmup";

const PreviewDialog = deferred<
  ComponentProps<typeof import("./PreviewDialog").PreviewDialog>
>(
  () =>
    import("./PreviewDialog").then(({ PreviewDialog }) => ({
      default: PreviewDialog,
    })),
  en("Opening action…"),
);
const SandboxServices = deferred<
  ComponentProps<typeof import("./SandboxServices").default>
>(() => import("./SandboxServices"), en("Loading…"));
function morePane(page: Page) {
  switch (page) {
    case "margin":
      return DemoMargin;
    case "swap":
      return SwapPage;
    case "settings":
      return PreviewSettingsPage;
    case "gas":
    case "aml":
    case "status":
    case "relayers":
      return SandboxServices;
  }
}
import { MarketSkeleton } from "../margin/MarketSkeleton";
const DemoMargin = deferred<
  ComponentProps<typeof import("./DemoMargin").default>
>(
  () => import("./DemoMargin"),
  en("Loading markets…"),
  ({ loop }) => <MarketSkeleton loop={loop} />,
);
const PreviewTransfers = deferred<
  ComponentProps<typeof import("./PreviewTransfers").PreviewTransfers>
>(
  () =>
    import("./PreviewTransfers").then(({ PreviewTransfers }) => ({
      default: PreviewTransfers,
    })),
  en("Loading transfers…"),
);
const ConnectDialog = lazy(() => import("../components/ConnectWalletDialog"));
const DemoSwapDialog = deferred<
  ComponentProps<typeof import("./DemoSwapDialog").DemoSwapDialog>
>(
  () =>
    import("./DemoSwapDialog").then(({ DemoSwapDialog }) => ({
      default: DemoSwapDialog,
    })),
  en("Opening swap…"),
);
/** The sandbox's market makers on the Private quotes tab, and what each pays over the market. */
const DEMO_MAKERS = [
  { name: en("Northwind (demo maker)"), improvementBps: 8 },
  { name: en("Harbor (demo maker)"), improvementBps: 3 },
];
function pageFromHash(pages: readonly Page[]): Page {
  const value = location.hash.slice(1);
  return pages.some((page) => page === value) ? (value as Page) : "overview";
}
export default function PreviewApp({
  config: listed,
  onConnected,
}: {
  config: Config;
  onConnected: (wallet: WalletLink) => void;
}) {
  usePaymentSounds();
  const config = useMemo(() => withDemoEth(listed), [listed]);
  const demoTokens = config.tokens.filter(
    (token): token is TokenConfig & { symbol: TokenSymbol } =>
      DEMO_SYMBOLS.includes(token.symbol as TokenSymbol),
  );
  const trading = useTradingSettings(true, true);
  const { pages } = trading;
  const [page, setPage] = useState<Page>(() => pageFromHash(pages));
  // Keep More in the previous frame until its destination can paint. A
  // deferred pane on its own would commit an empty fallback on first use.
  const pane = iPhoneApp() && morePane(page);
  if (pane) use<unknown>(pane.preload());
  const accrualScope = `${config.chainId}:${config.deploymentId}:${demoTokens.map((token) => token.symbol).join(",")}`;
  const symbols = demoTokens.map((token) => token.symbol);
  const detail = useAssetPage(page === "overview" ? accrualScope : undefined);
  const detailToken =
    detail.symbol && demoTokens.find((token) => token.symbol === detail.symbol);
  const [assetSwap, setAssetSwap] = useState<SwapDraft>();
  const swapInputs = useRef<SwapDraft>(null);
  const [snapshot, setSnapshot] = useState(
    () => readDemoAccount(accrualScope, symbols) ?? newDemoAccount(symbols),
  );
  const { account, startedAt: demoStartedAt } = snapshot;
  const marginLink = useMarginTarget(page, navigate);
  const showMargin =
    trading.available &&
    page === "overview" &&
    !!account.leveragedPositions?.length;
  const tradingPrices = useTradingMarket(
    config,
    showMargin || ((page === "margin" || page === "leverage") && trading[page]),
  );
  const marginPositions =
    tradingPrices.market && showMargin
      ? demoMarginPositions(tradingPrices.market, account)
      : [];
  const marginSummary = overviewPositions(
    tradingPrices.market,
    marginPositions,
    !tradingPrices.market && showMargin,
    showMargin &&
      (tradingPrices.failed ||
        (!!tradingPrices.market &&
          marginPositions.length !== account.leveragedPositions?.length)),
  );
  const snapshotRef = useRef(snapshot);
  function setAccount(next: typeof account) {
    const latest = readDemoAccount(accrualScope, symbols);
    if (latest && latest.revision !== snapshotRef.current.revision) {
      snapshotRef.current = latest;
      setSnapshot(latest);
      throw new Error(
        "This sandbox changed in another tab. Review the updated balance and try again.",
      );
    }
    const previous = snapshotRef.current.account;
    // All sandbox spends draw down the idle balance before the earning balance.
    if (previous.idleBalances && next.idleBalances === previous.idleBalances) {
      const idleBalances = { ...previous.idleBalances };
      for (const symbol of symbols) {
        const idle = idleBalances[symbol];
        const spent = previous.balances[symbol] - next.balances[symbol];
        if (idle && spent > 0n)
          idleBalances[symbol] = spent < idle ? idle - spent : 0n;
      }
      next = { ...next, idleBalances };
    }
    // Notes follow the balances: a deposit adds one, a spend keeps its change as one.
    next = {
      ...next,
      notes: followDemoNotes(next.notes, demoPositions(next, demoTokens)),
    };
    const nextSnapshot = {
      ...snapshotRef.current,
      account: next,
      revision: crypto.randomUUID(),
    };
    snapshotRef.current = nextSnapshot;
    saveDemoAccount(accrualScope, nextSnapshot);
    setSnapshot(nextSnapshot);
  }
  useEffect(() => {
    if (!readDemoAccount(accrualScope, symbols))
      saveDemoAccount(accrualScope, snapshotRef.current);
    const sync = (event: StorageEvent) => {
      if (event.key !== demoAccountKey(accrualScope)) return;
      const next = parseDemoAccount(event.newValue, symbols);
      if (next && next.revision !== snapshotRef.current.revision) {
        proving.cancel();
        snapshotRef.current = next;
        setSnapshot(next);
        setDialog(undefined);
        setAssetYield(undefined);
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [accrualScope]);
  const proving = useDemoProving();
  const [theme, setTheme] = useTheme();
  const [hidden, setHidden] = useState(false);
  const [years, setYears] = useState(0.5),
    [monthly, setMonthly] = useState(0);
  const [filter, setFilter] = useState("all");
  const [dialog, setDialog] = useState<{
    kind: PreviewDialogKind | "swap";
    token: TokenSymbol;
    request?: DemoRequest;
    /** A transfer opened from a sandbox link. */
    transferText?: string;
    id: number;
    previousHeight?: number;
    /** Reviews belong to the form that supplied the amount. */
    origin?: Page;
  }>();
  // Examples prove too (use-demo-proving.ts): ready the prover where they do.
  useProofWarmup(
    page === "swap" ||
      page === "notes" ||
      ["send", "withdraw", "receive", "swap"].includes(dialog?.kind ?? ""),
  );
  const [assetYield, setAssetYield] = useState<{
    token: TokenSymbol;
    earn: boolean;
    /** Opened from the nudge: start with all idle funds. */
    all?: boolean;
  }>();
  const yieldToken = demoTokens.find(
    ({ symbol }) => symbol === assetYield?.token,
  );
  const [toast, setToast] = useState("");
  const [requestError, setRequestError] = useState("");
  const [celebration, setCelebration] = useState(0);
  const {
    rates,
    loading,
    online,
    now: ratesNow,
    retry,
  } = usePreviewRates(config);
  const rate = (symbol: TokenSymbol) =>
    sandboxRate(rates, symbol, ratesNow)?.apr ?? SANDBOX_FALLBACK_APR;
  const aaveApy = (symbol: TokenSymbol) => apyFromApr(rate(symbol));
  const rateText = (
    symbol: TokenSymbol,
    apy: number | undefined = aaveApy(symbol),
  ) => {
    const current = sandboxRate(rates, symbol, ratesNow);
    if (apy === undefined) return en("Rate unavailable");
    const percent = (apy * 100).toFixed(2);
    if (!current) return en`${percent}% example APY`;
    const saved = ratesNow - current.fetchedAt >= RATE_FRESH_AGE;
    return saved ? en`${percent}% net APY · saved` : en`${percent}% net APY`;
  };
  const totalValue = (balances: Record<TokenSymbol, bigint>) =>
    demoTokens.reduce(
      (sum, token) => sum + demoValue(balances[token.symbol], token.symbol),
      0,
    );
  const portfolioYield = (balances: Record<TokenSymbol, bigint>) =>
    sandboxPortfolioYield(
      demoTokens.map(({ symbol }) => ({
        symbol,
        value: demoValue(balances[symbol], symbol),
      })),
      rates,
      ratesNow,
    );
  const idleBalance = (symbol: TokenSymbol) =>
    account.idleBalances?.[symbol] ?? 0n;
  const earningBalance = (symbol: TokenSymbol) =>
    account.balances[symbol] - idleBalance(symbol);
  const accountYield = sandboxPortfolioYield(
    demoTokens.map(({ symbol }) => ({
      symbol,
      value: demoValue(earningBalance(symbol), symbol),
    })),
    rates,
    ratesNow,
  );
  const poolYield = portfolioYield(account.pool);
  const holdings = totalValue(account.balances);
  const accountPortfolio = valueTotalPortfolio(
    {
      fetchedAt: demoStartedAt,
      assets: demoTokens.flatMap(({ symbol }) => [
        {
          valueUsd: demoValue(earningBalance(symbol), symbol),
          apr: rate(symbol),
          rateAvailable: true,
        },
        {
          valueUsd: demoValue(idleBalance(symbol), symbol),
          apr: 0,
          rateAvailable: true,
        },
      ]),
    },
    demoStartedAt,
  );
  const accountPrincipal = accountPortfolio?.totalUsd ?? holdings;
  const apr = accountPortfolio?.apr;
  const shieldNow = Math.max(ratesNow, demoStartedAt) + account.clockOffset;
  const accountSimulation = useDemoBalance(`${accrualScope}:account`, {
    balance: accountPortfolio?.totalUsd ?? holdings,
    apr: accountPortfolio?.apr,
    fetchedAt: demoStartedAt,
    holdingsKey: `demo-${demoStartedAt}`,
  });
  // Each visit opens as a real account's overview does: the balance as last seen, syncing, then
  // rolling to today's figure.
  const demoSync = useDemoSync(`${accrualScope}:account`, loading);
  function refreshDemo() {
    retry();
    return demoSync.resync();
  }
  const poolSimulation = useDemoBalance(`${accrualScope}:pool`, {
    balance: totalValue(account.pool),
    apr: poolYield.apr,
    fetchedAt: demoStartedAt,
    holdingsKey: `demo-pool-${demoStartedAt}`,
  });
  const [swapDraft, setSwapDraft] = useState<SwapDraft>();
  const demoOrdersPanel = useRef<HTMLElement>(null);
  const { focusDeposit, showDeposit } = useShieldDepositFocus();
  const quickPages = useQuickActionPages(page, navigate);
  const actionDrafts = useRef<Partial<Record<AccountAction, DemoDraft>>>({});
  const rememberedSwapDraft = useRef<SwapDraft | undefined>(undefined);
  const open = useCallback(
    (
      kind: PreviewDialogKind | "swap",
      token: TokenSymbol = "USDC",
      options?: { previousHeight?: number; origin?: Page },
    ) => {
      proving.cancel();
      setSwapDraft(undefined);
      setAssetYield(undefined);
      setDialog({ kind, token, id: Date.now(), ...options });
    },
    [proving.cancel],
  );
  const actionSwitch = useRef(0);
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const switchAction = async (
    kind: PreviewDialogKind | AccountAction,
    source?: HTMLDivElement,
  ) => {
    const request = ++actionSwitch.current;
    const current = dialogRef.current;
    if (kind === current?.kind) return;
    // Keep the current card visible until the next form's code is ready.
    try {
      await (kind === "swap"
        ? DemoSwapDialog.preload()
        : PreviewDialog.preload());
    } catch {
      notify(en("This action could not load. Please try again."));
      return;
    }
    if (request !== actionSwitch.current || dialogRef.current !== current)
      return;
    const draft = isAccountAction(kind)
      ? actionDrafts.current[kind]
      : undefined;
    open(kind, draft?.token, {
      previousHeight: source?.getBoundingClientRect().height,
    });
    if (kind === "swap") setSwapDraft(rememberedSwapDraft.current);
  };
  const landingIntentConsumed = useRef(false);
  useEffect(() => {
    if (landingIntentConsumed.current) return;
    const draft = readLandingDraft(window.location.hash, symbols);
    if (!draft) return;
    landingIntentConsumed.current = true;
    const symbol = draft.asset;
    if (draft.action === "swap") {
      // A link fills the editable ticket. Review starts only after the user asks.
      setAssetSwap({
        source: symbol,
        destination: draft.destination,
        amount: draft.amount,
      });
      setPage("swap");
    } else {
      actionDrafts.current[draft.action] = {
        token: symbol,
        amount: draft.amount,
        recipient: draft.action === "send" ? sandboxAddress("Alex") : "",
      };
      open(draft.action, symbol);
    }
    history.replaceState(
      null,
      "",
      location.pathname +
        location.search +
        (draft.action === "swap" ? "#swap" : ""),
    );
  }, [demoTokens, open]);
  const close = useCallback(() => {
    proving.cancel();
    setDialog(undefined);
  }, [proving.cancel]);
  const notify = useCallback((message: string) => setToast(message), []);
  // Panels sit beside the page rather than over it, so a toast need not wait
  // for one to close; it would otherwise cover the panel's buttons.
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const read = () => {
      proving.cancel();
      setPage(pageFromHash(pages));
      setRequestError("");
      if (location.hash.startsWith("#request=")) {
        setRequestError(
          en(
            "This is a real payment request. The demo cannot send real funds; use the sender’s matching SEAL deployment.",
          ),
        );
        return;
      }
      try {
        const transferText = readDemoLink(location.hash);
        if (transferText) {
          setDialog({
            kind: "receive",
            token: "USDC",
            transferText,
            id: Date.now(),
          });
          history.replaceState(
            null,
            "",
            location.pathname + location.search + "#notes",
          );
          return;
        }
        const request = readDemoRequest(location.hash);
        if (request) {
          if (!demoTokens.some((token) => token.symbol === request.token))
            throw new Error("Unsupported demo asset");
          setDialog({
            kind: "send",
            token: request.token,
            request,
            id: Date.now(),
          });
          history.replaceState(
            null,
            "",
            location.pathname + location.search + "#overview",
          );
        }
      } catch {
        setRequestError(
          en(
            "This demo payment link is invalid. Ask your friend to create another link.",
          ),
        );
      }
    };
    read();
    window.addEventListener("hashchange", read);
    window.addEventListener("popstate", read);
    return () => {
      window.removeEventListener("hashchange", read);
      window.removeEventListener("popstate", read);
    };
  }, [proving.cancel, pages]);
  // Dismiss a docked review on sidebar navigation, browser history and deep links.
  // Keep the editable draft so it can be reused without reviving confirmation.
  useEffect(() => {
    if (dialog?.origin && dialog.origin !== page) close();
  }, [dialog?.origin, page, close]);
  // A review opened from the swap ticket belongs to the swap page: it waits
  // there, with its proof still running, while other pages are open.
  const swapPanel = dialog?.kind === "swap" && Boolean(swapDraft);
  function navigate(next: Page) {
    if (page === "swap" && next === "shield")
      setAssetSwap(swapInputs.current ?? undefined);
    else if (next !== "swap" && next !== "shield") setAssetSwap(undefined);
    if (!swapPanel) proving.cancel();
    if (page !== next) history.pushState(null, "", "#" + next);
    setPage(next);
  }
  function reset(empty = false) {
    proving.cancel();
    const next = newDemoAccount(symbols, empty);
    snapshotRef.current = next;
    saveDemoAccount(accrualScope, next);
    setSnapshot(next);
    setDialog(undefined);
    setSwapDraft(undefined);
    setAssetSwap(undefined);
    setHidden(false);
    notify(empty ? en("Empty demo account ready") : en("Demo account reset"));
  }
  async function operate(operation: DemoOperation) {
    // Validate before spending proving time; commit only after local verification.
    if (
      "token" in operation &&
      !demoTokens.some((token) => token.symbol === operation.token)
    )
      return false;
    applyDemoOperation(
      snapshotRef.current.account,
      operation,
      "validation",
      Date.now(),
      config,
    );
    if (
      operation.kind === "swap" &&
      !demoPairs(config.chainId).some(
        ([a, b]) =>
          (a === operation.token && b === operation.to) ||
          (b === operation.token && a === operation.to),
      )
    )
      return false;
    if (!(await proving.run(operation))) return false;
    const commit = () => {
      const next = applyDemoOperation(
        snapshotRef.current.account,
        operation,
        crypto.randomUUID(),
        Date.now(),
        config,
      );
      setAccount(next);
    };
    if (navigator.locks)
      await navigator.locks.request(`seal-demo:${accrualScope}`, commit);
    else commit();
    setCelebration(Date.now());
    if (operation.kind !== "cancel") playPaymentSound();
    return true;
  }
  function combineDemoPosition(key: DemoPositionKey) {
    const current = snapshotRef.current.account;
    setAccount({
      ...current,
      notes: combineDemoNotes(
        followDemoNotes(current.notes, demoPositions(current, demoTokens)),
        key,
      ),
    });
    playPaymentSound();
    notify(
      key.endsWith(":aave")
        ? en`Sandbox ${key.replace(":aave", "")} · Aave notes combined`
        : en`Sandbox ${key.replace(":idle", "")} · Idle notes combined`,
    );
  }
  function finishYieldConversion(
    token: TokenSymbol,
    earn: boolean,
    value: bigint,
  ) {
    const current = snapshotRef.current.account;
    const idle = current.idleBalances?.[token] ?? 0n;
    const next = earn ? idle - value : idle + value;
    if (next < 0n || next > current.balances[token])
      throw new Error("The selected amount exceeds your available balance.");
    setAccount({
      ...current,
      idleBalances: { ...current.idleBalances, [token]: next },
    });
    setAssetYield(undefined);
    playPaymentSound();
    notify(
      earn
        ? en`Sandbox ${token} is earning through Aave`
        : en`Sandbox ${token} returned to your private balance`,
    );
  }
  const heldTokens = demoTokens.filter(
    ({ symbol }) => account.balances[symbol] > 0n,
  );
  const earning = (apr ?? 0) > 0;
  const assets = () =>
    heldTokens.map((token) => ({
      symbol: token.symbol,
      balance: demoUnits(account.balances[token.symbol], token.symbol),
      rate:
        earningBalance(token.symbol) > 0n
          ? rateText(
              token.symbol,
              blendedAssetApy(
                account.balances[token.symbol],
                earningBalance(token.symbol),
                aaveApy(token.symbol),
              ),
            )
          : en`${(0).toFixed(2)}% net APY`,
      idle:
        token.mode === "aave"
          ? demoUnits(idleBalance(token.symbol), token.symbol)
          : 0,
      earning:
        token.mode === "aave" &&
        earningBalance(token.symbol) > 0n &&
        idleBalance(token.symbol) === 0n,
    }));
  const pending = account.transfers.filter(
    (transfer) => transfer.state === "pending",
  );
  const incoming = pending.filter(
    (transfer) => transfer.direction === "incoming",
  );
  const projectionApr =
    accountPortfolio?.apy !== undefined && accountPortfolio.apy > -1
      ? Math.log1p(accountPortfolio.apy)
      : apr;
  const accountBalanceCard = (
    <BalanceCard
      marginEquityUsd={marginSummary.equity}
      balance={
        demoSync.syncing && demoSync.seenAt
          ? accountSimulation.value(demoSync.seenAt)
          : accountPrincipal
      }
      paused={demoSync.syncing}
      interactiveHighlight={page === "overview"}
      apr={apr}
      netApy={accountPortfolio?.apy}
      dailyYieldUsd={accountPortfolio?.dailyUsd}
      totalUsd
      exampleRate={accountYield.fallback}
      fetchedAt={demoStartedAt}
      holdingsKey={`demo-${demoStartedAt}`}
      simulation={accountSimulation}
      hidden={hidden}
      onToggle={() => setHidden(!hidden)}
      account={
        <>
          <AccountAvatar
            size={39}
            account={{ avatar: sandboxAddress("You") }}
          />
          <div>
            <h2>{t("Demo account")}</h2>
            <span>
              {plural(heldTokens.length, "# asset", "# assets")} ·{" "}
              {t("Sandbox")}
            </span>
          </div>
        </>
      }
      rateSource={
        accountYield.fallback
          ? t("Includes example Aave rates")
          : `Aave V3 · ${config.chainName}`
      }
      demo
      sync={demoSync.syncing ? "syncing" : earning ? "synced" : "none"}
      status={
        !earning
          ? t("Demo funds only.")
          : accountYield.fallback
            ? t("Demo assets · using an example yield")
            : t("Demo assets · earning an illustrative yield")
      }
    />
  );
  const growth = (
    <GrowthPanel
      principal={accountPrincipal}
      apr={projectionApr}
      netApy={accountPortfolio?.apy}
      years={years}
      onYearsChange={setYears}
      monthly={monthly}
      onMonthlyChange={setMonthly}
      hidden={hidden}
      onReveal={() => setHidden(!hidden)}
      yieldDescription={
        accountYield.fallback
          ? t("Example yield")
          : t("Variable Aave supply rate")
      }
      demo
    />
  );
  const poolApr = poolYield.apr;
  return (
    <DemoProvingContext.Provider value={proving}>
      <AppShell
        config={config}
        page={page}
        pages={pages}
        asset={
          detailToken
            ? { symbol: detailToken.symbol, back: detail.back }
            : undefined
        }
        onNavigate={navigate}
        onRefresh={refreshDemo}
        onNavigateIntent={(next) => {
          const target =
            next === "overview"
              ? GrowthPanel
              : next === "notes"
                ? PreviewTransfers
                : morePane(next);
          if (target) void target.preload().catch(() => {});
        }}
        onDeposit={() =>
          showDeposit(() => {
            if (!swapPanel) setDialog(undefined);
            navigate("shield");
          })
        }
        incoming={incoming.length}
        notifications={
          <DemoNotifications
            incoming={incoming.length}
            view={() => open("receive")}
          />
        }
        celebration={celebration}
        walletButton={
          appShell ? null : (
            <ConnectWalletButton onClick={() => open("connect")} />
          )
        }
      >
        <PaymentDocument />
        {requestError && (
          <div className="form-error" role="alert">
            {say(requestError)}
            <button
              className="text-button"
              onClick={() => {
                setRequestError("");
                history.replaceState(null, "", "#overview");
              }}
            >
              {t("Dismiss")}
            </button>
          </div>
        )}
        {detailToken && (
          <AssetPage
            symbol={detailToken.symbol}
            decimals={detailToken.decimals}
            total={account.balances[detailToken.symbol]}
            earning={
              detailToken.mode === "aave"
                ? earningBalance(detailToken.symbol)
                : 0n
            }
            apy={aaveApy(detailToken.symbol)}
            rate={
              detailToken.mode === "aave"
                ? rateText(detailToken.symbol)
                : undefined
            }
            network={t("Sandbox")}
            hidden={hidden}
            toggle={() => setHidden(!hidden)}
            busy={proving.running}
            canSwap={symbols.length > 1 && !swapPanel}
            action={(kind) => {
              if (kind === "send")
                return quickPages.go("send", detailToken.symbol);
              if (kind === "swap") {
                setAssetSwap({
                  source: detailToken.symbol,
                  destination: preferredSwapToken(symbols, detailToken.symbol),
                  amount: "",
                });
                navigate("swap");
              } else {
                delete actionDrafts.current[kind];
                open(kind, detailToken.symbol);
              }
            }}
            convert={
              detailToken.mode === "aave"
                ? (earn) => setAssetYield({ token: detailToken.symbol, earn })
                : undefined
            }
          />
        )}
        {(page === "margin" || page === "leverage") && trading[page] && (
          <DemoMargin
            key={page}
            prices={tradingPrices}
            target={marginLink.target}
            loop={page === "leverage"}
            config={config}
            account={account}
            positions={demoPositions(account, demoTokens)}
            hidden={hidden}
            commit={async (update) => {
              const save = () =>
                setAccount(update(snapshotRef.current.account));
              if (navigator.locks)
                await navigator.locks.request(
                  `seal-demo:${accrualScope}`,
                  save,
                );
              else save();
              playPaymentSound();
            }}
            deposit={(token, amount) => {
              actionDrafts.current.deposit = { token, amount, recipient: "" };
              open("deposit", token, { origin: page });
            }}
          />
        )}
        {page === "swap" && (
          <>
            <SwapPage
              draft={swapInputs}
              initialDraft={swapPanel ? swapDraft : assetSwap}
              config={config}
              balances={account.balances}
              open={(draft) => {
                open("swap");
                setSwapDraft(draft);
              }}
              disabled={proving.running}
              privateQuotes={DEMO_MAKERS}
              book={(base, quote, market) => ({
                book: bookFromOrders(
                  (account.orders ?? [])
                    .filter((order) => demoOrderStatus(order) === "open")
                    .map((order) => ({
                      source: order.source,
                      destination: order.destination,
                      sell: Number(
                        decimalUnits(
                          BigInt(order.amount),
                          ASSETS[order.source].decimals,
                        ),
                      ),
                      receive: Number(
                        decimalUnits(
                          BigInt(order.minimum),
                          ASSETS[order.destination].decimals,
                        ),
                      ),
                      mine: true,
                    })),
                  base,
                  quote,
                  exampleBook(
                    base,
                    quote,
                    market ?? 0,
                    [base, quote].every(
                      (symbol) =>
                        config.tokens.find((t) => t.symbol === symbol)
                          ?.stablecoin,
                    ),
                  ),
                ),
                note: t("Example liquidity. Your open orders are marked."),
              })}
              ordersCount={
                (account.orders ?? []).filter(
                  (order) => demoOrderStatus(order) === "open",
                ).length
              }
              orders={
                <DemoLimitOrders
                  account={account}
                  disabled={proving.running}
                  hidden={hidden}
                  panelRef={demoOrdersPanel}
                  commit={(update) =>
                    setAccount(update(snapshotRef.current.account))
                  }
                />
              }
            />
          </>
        )}
        {page === "overview" && !detailToken && (
          <AccountOverview
            balance={accountBalanceCard}
            margin={
              showMargin && (
                <MarginOverview
                  book={marginSummary}
                  {...{ trading, hidden }}
                  navigate={marginLink.view}
                  disabled={proving.running}
                  refresh={tradingPrices.refresh}
                />
              )
            }
            quickActions={
              <QuickActions
                disabled={proving.running}
                onAction={(action) => {
                  if (action === "deposit")
                    showDeposit(() => {
                      if (!swapPanel) setDialog(undefined);
                      navigate("shield");
                    });
                  else quickPages.go(action);
                }}
              />
            }
            welcome={
              <AccountWelcome
                allClear
                badge={incoming.length ? t("TRY IT OUT") : t("PRIVATE SAVINGS")}
                title={
                  incoming.length
                    ? t("Try a private transfer.")
                    : t("Save and send privately.")
                }
                description={
                  incoming.length
                    ? t(
                        "An example payment from Sam is ready. See how receiving privately works.",
                      )
                    : t(
                        "Explore deposits, swaps and private payments with demo funds.",
                      )
                }
                action={
                  <button
                    className="text-button"
                    onClick={() =>
                      incoming.length ? open("receive") : navigate("notes")
                    }
                  >
                    {incoming.length
                      ? t("Try receiving")
                      : t("Explore transfers")}{" "}
                    <ArrowRight size={15} />
                  </button>
                }
              />
            }
            orders={
              <DemoLimitOrders
                account={account}
                disabled={proving.running}
                hidden={hidden}
                commit={(update) =>
                  setAccount(update(snapshotRef.current.account))
                }
              />
            }
            insights={
              <SandboxRateNotice
                rates={rates}
                expected={config.tokens.length}
                loading={loading}
                online={online}
                now={ratesNow}
                retry={retry}
              />
            }
            growth={growth}
            assets={(growthToggle) => (
              <AssetList
                table
                heading={t("Your assets")}
                headerAction={
                  <>
                    <RefreshBalances
                      busy={proving.running}
                      refreshing={demoSync.syncing}
                      onRefresh={refreshDemo}
                    />
                    {growthToggle}
                  </>
                }
                onAction={(kind, symbol) => open(kind, symbol)}
                assets={assets()}
                holdingsOnly
                compact
                hidden={hidden}
                rateSource={config.chainName}
                demo
                onEarn={(symbol) =>
                  setAssetYield({ token: symbol, earn: true, all: true })
                }
                onSelect={detail.open}
              />
            )}
            activity={
              <ActivityPanel
                title={
                  <>
                    {t("Recent activity")}{" "}
                    <small className="example-tag">{t("Demo")}</small>
                  </>
                }
                action={<ViewActivity onClick={() => navigate("activity")} />}
              >
                <ActivityView
                  activity={account.activity.slice(0, 4)}
                  contacts={account.contacts}
                  hidden={hidden}
                  onDeposit={() => open("deposit")}
                />
              </ActivityPanel>
            }
          />
        )}
        {page === "overview" && !detailToken && (
          <DemoPositionsSection
            positions={demoPositions(account, demoTokens)}
            notes={followDemoNotes(
              account.notes,
              demoPositions(account, demoTokens),
            )}
            hidden={hidden}
            proving={proving}
            combine={combineDemoPosition}
            convert={finishYieldConversion}
          />
        )}
        {page === "shield" && (
          <ShieldPage
            initialAction={quickPages.shieldAction}
            focusDeposit={focusDeposit}
            tokens={demoTokens.map((token) => token.symbol)}
            shielded={Object.fromEntries(
              demoTokens.map((token) => [
                token.symbol,
                demoUnits(account.balances[token.symbol], token.symbol),
              ]),
            )}
            wallet={Object.fromEntries(
              demoTokens.map((token) => [
                token.symbol,
                demoUnits(account.wallet[token.symbol], token.symbol),
              ]),
            )}
            events={demoPoolHistory(
              account,
              demoTokens.map((token) => token.symbol),
              shieldNow,
            )}
            now={shieldNow}
            destinations={DEMO_WALLETS}
            disabled={proving.running}
            demo
            depositAddress={(symbol) => (
              <DemoDepositAddress
                key={symbol}
                symbol={symbol as TokenSymbol}
                wallet={account.wallet[symbol as TokenSymbol]}
                network={config.chainName}
                disabled={proving.running}
                onSwept={(token, amount, fee) => {
                  const next = applyDemoOperation(
                    snapshotRef.current.account,
                    { kind: "deposit", token, amount, fee },
                    crypto.randomUUID(),
                    Date.now(),
                    config,
                  );
                  setAccount(next);
                  setCelebration(Date.now());
                  playPaymentSound();
                }}
              />
            )}
            onDeposit={(token, amount) => {
              actionDrafts.current.deposit = { token, amount, recipient: "" };
              open("deposit", token, { origin: page });
            }}
            onWithdraw={(token, amount, to) => {
              actionDrafts.current.withdraw = { token, amount, recipient: to };
              open("withdraw", token, { origin: page });
            }}
          />
        )}
        {page === "notes" && (
          <PreviewTransfers
            initialTab={quickPages.transfersTab}
            initialAsset={quickPages.transferAsset}
            chainId={config.chainId}
            account={account}
            tokens={demoTokens.map((token) => token.symbol)}
            balances={Object.fromEntries(
              demoTokens.map((token) => [
                token.symbol,
                demoUnits(account.balances[token.symbol], token.symbol),
              ]),
            )}
            onSend={(token, amount, recipient, choice) => {
              actionDrafts.current.send = {
                token,
                amount,
                recipient,
                ...choice,
              };
              open("send", token, { origin: page });
            }}
            saveContact={(address, name) => {
              const current = snapshotRef.current.account;
              const canonical = canonicalContactAddress(address, 1);
              setAccount({
                ...current,
                contacts: [
                  ...current.contacts.filter(
                    (contact) => contact.address !== canonical,
                  ),
                  { address: canonical, name },
                ],
              });
              notify(en`Saved ${name} to your sandbox contacts`);
            }}
            hidden={hidden}
            open={open}
            operate={operate}
            notify={notify}
            onAdvance={() => {
              const next = {
                ...snapshotRef.current.account,
                clockOffset:
                  snapshotRef.current.account.clockOffset + DEMO_DELAY,
              };
              setAccount(next);
              notify(en("Demo clock advanced 7 days"));
            }}
          />
        )}
        {page === "activity" && (
          <ActivityPanel
            title={
              <>
                {t("Activity")}{" "}
                <small className="example-tag">{t("Demo")}</small>
              </>
            }
            action={
              <button
                className="icon-button"
                aria-label={hidden ? t("Show balance") : t("Hide balance")}
                onClick={() => setHidden(!hidden)}
              >
                {hidden ? <EyeOff size={21} /> : <Eye size={21} />}
              </button>
            }
          >
            <div
              className="account-activity-filters"
              role="group"
              aria-label={t("Activity filter")}
            >
              {[
                ["all", t("All")],
                ["deposit", t("Deposits")],
                ["send", t("Transfers")],
                ["receive", t("Received")],
                ["withdraw", t("Withdrawals")],
                ["swap", t("Swaps")],
                ["reclaim", t("Reclaims")],
              ].map(([value, label]) => (
                <button
                  key={value}
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <ActivityView
              activity={account.activity.filter(
                (item) => filter === "all" || item.kind === filter,
              )}
              contacts={account.contacts}
              hidden={hidden}
              onDeposit={() => open("deposit")}
            />
          </ActivityPanel>
        )}
        {page === "pool" && (
          <PoolOverview
            balance={
              <BalanceCard
                interactiveHighlight
                balance={totalValue(account.pool)}
                apr={poolApr}
                exampleRate={poolYield.fallback}
                fetchedAt={demoStartedAt}
                holdingsKey={`demo-pool-${demoStartedAt}`}
                simulation={poolSimulation}
                assetLabel={plural(demoTokens.length, "# asset", "# assets")}
                rateSource={
                  poolYield.fallback
                    ? t("Includes example Aave rates")
                    : `Aave V3 · ${config.chainName} · ${t("demo reference")}`
                }
                demo
                pool
                status={t("Example pool · not real protocol TVL")}
              />
            }
            caption={t("Example balances")}
            rows={demoTokens.map((token) => ({
              symbol: token.symbol,
              value: money(demoValue(account.pool[token.symbol], token.symbol)),
              rate: say(rateText(token.symbol)),
            }))}
            note={t(
              "APYs use available Aave V3 supply rates from {network}, with no SEAL fee on yield. Missing rates use a 3.14% example APY. Embedded wstETH staking appreciation is separate. Dollar values use fixed example prices while balances and trades are simulated.",
              { network: config.chainName },
            )}
          />
        )}
        {(page === "gas" ||
          page === "aml" ||
          page === "status" ||
          page === "relayers") && (
          <SandboxServices
            page={page}
            symbols={symbols}
            account={account}
            hidden={hidden}
            onDeposit={() => open("deposit")}
          />
        )}
        {page === "settings" && (
          <PreviewSettingsPage
            trading={trading}
            key={demoStartedAt}
            config={config}
            preferences={{
              sandbox: true,
              switchDisabled: proving.running,
              theme,
              setTheme,
              celebration,
              setCelebration,
            }}
            sandbox={{ reset, open }}
            pool={() => navigate("pool")}
          />
        )}
      </AppShell>
      {dialog?.kind === "connect" && (
        <Suspense
          fallback={
            <PendingContent label={t("Opening wallet options…")}>
              <div className="wallet-dialog-loading" role="status">
                {t("Opening wallet options…")}
              </div>
            </PendingContent>
          }
        >
          <ConnectDialog
            config={config}
            sandbox
            close={close}
            connected={onConnected}
          />
        </Suspense>
      )}
      {dialog &&
        (!dialog.origin || dialog.origin === page) &&
        dialog.kind !== "connect" &&
        dialog.kind !== "swap" && (
          <Suspense
            fallback={
              <PendingContent label={t("Opening action…")}>
                <div className="wallet-dialog-loading" role="status">
                  {t("Opening action…")}
                </div>
              </PendingContent>
            }
          >
            <PreviewDialog
              config={config}
              key={dialog.id}
              kind={dialog.kind}
              startInReview={!!dialog.origin}
              tokens={demoTokens.map((token) => token.symbol)}
              token={dialog.token}
              initialDraft={
                isAccountAction(dialog.kind)
                  ? actionDrafts.current[dialog.kind]
                  : undefined
              }
              onDraftChange={(draft) => {
                if (isAccountAction(dialog.kind))
                  actionDrafts.current[dialog.kind] = draft;
              }}
              request={dialog.request}
              transferText={dialog.transferText}
              account={account}
              onClose={close}
              onOperation={operate}
              proving={proving}
              onAction={(kind, source) => {
                if (isAccountAction(kind)) void switchAction(kind, source);
                else open(kind);
              }}
              previousHeight={dialog.previousHeight}
              notify={notify}
              chainId={config.chainId}
              rate={rate}
            />
          </Suspense>
        )}
      {assetYield && yieldToken && (
        <DemoAssetYieldConversion
          symbol={yieldToken.symbol}
          decimals={yieldToken.decimals}
          earn={assetYield.earn}
          balance={
            assetYield.earn
              ? idleBalance(yieldToken.symbol)
              : earningBalance(yieldToken.symbol)
          }
          hidden={hidden}
          proving={proving}
          initialAmount={
            assetYield.all
              ? decimalUnits(
                  idleBalance(yieldToken.symbol),
                  yieldToken.decimals,
                )
              : undefined
          }
          close={() => {
            proving.cancel();
            setAssetYield(undefined);
          }}
          confirm={(value) =>
            finishYieldConversion(yieldToken.symbol, assetYield.earn, value)
          }
        />
      )}
      {dialog?.kind === "swap" && swapDraft?.kind === "limit" && (
        <DemoLimitOrderDialog
          active={page === "swap"}
          draft={swapDraft}
          account={account}
          config={config}
          proving={proving}
          close={close}
          viewOrders={() => {
            close();
            requestAnimationFrame(() => demoOrdersPanel.current?.focus());
          }}
          commit={(update) => setAccount(update(snapshotRef.current.account))}
        />
      )}
      {dialog?.kind === "swap" && swapDraft?.kind !== "limit" && (
        <Suspense
          fallback={
            <PendingContent label={t("Opening swap…")}>
              <div className="wallet-dialog-loading" role="status">
                {t("Opening swap…")}
              </div>
            </PendingContent>
          }
        >
          <DemoSwapDialog
            // Each review starts with the current terms of the mounted ticket.
            key={dialog.id}
            active={!swapPanel || page === "swap"}
            onAction={
              swapDraft && dialog.previousHeight === undefined
                ? undefined
                : switchAction
            }
            previousHeight={dialog.previousHeight}
            onDraftChange={(draft) => {
              rememberedSwapDraft.current = draft;
            }}
            initialDraft={swapDraft}
            config={config}
            account={account}
            chainId={config.chainId}
            tokens={demoTokens.map((token) => token.symbol)}
            proving={proving}
            operate={operate}
            close={close}
            rateText={rateText}
            rate={rate}
          />
        </Suspense>
      )}
      {toast && (
        <AccountNotification
          message={say(toast)}
          dismiss={() => setToast("")}
        />
      )}
    </DemoProvingContext.Provider>
  );
}
