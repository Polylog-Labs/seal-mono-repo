import { ActionError } from "./components/ActionError";
import { PendingContent } from "./components/PendingContent";
import { FinancialValue } from "./components/FinancialValue";
import { FlowingBackground } from "./components/FlowingBackground";
import { PublicRateStatus } from "./components/PublicRateStatus";
import { illustrations } from "../../shared/illustrations";
import { AdvancedProofBenchmarks } from "./components/AdvancedProofBenchmarks";
import {
  ConnectedWalletButton,
  ConnectWalletButton,
} from "./components/ConnectedWalletButton";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  FlaskConical,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react";
import type { Config } from "./types";
import {
  disconnectRememberedWallet,
  forgetWallet,
  rememberWallet,
  restoreWallet,
  type WalletLink,
} from "./wallet-connection";
import { walletError } from "./wallet-errors";
import { useTheme } from "./use-theme";
import { en, plural, say, t } from "../../shared/i18n/core";
import { AppearanceControl } from "./components/AppearanceControl";
import { AppShell } from "./components/AppShell";
import { BalanceCard } from "./components/BalanceCard";
import { GrowthPanel } from "./components/GrowthPanel";
import { SwapPage } from "./components/SwapPage";
import { TokenBadge } from "./components/TokenBadge";
import { Modal } from "./components/Modal";
import { navigation, type Page } from "./components/navigation";
import { usePreviewRates } from "./preview/use-preview-rates";
import { RATE_FRESH_AGE, RATE_SAVED_AGE } from "./preview/rate-cache";
import { apyFromApr } from "./math";
import { sandboxPathForChain } from "./network";
import { useDeployments } from "./deployment-context";
import "./components/overview.css";
const ConnectDialog = lazy(() => import("./components/ConnectWalletDialog"));

export default function OverviewHome({
  config,
  initialWallet,
}: {
  config: Config;
  initialWallet?: WalletLink;
}) {
  const [wallet, setWallet] = useState<WalletLink | null>(
    initialWallet || null,
  );
  const [restoring, setRestoring] = useState(!initialWallet);
  const [modal, setModal] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [chain, setChain] = useState("");
  const [theme, setTheme] = useTheme();
  const epoch = useRef(0);
  const deployments = useDeployments();
  useEffect(
    () => deployments?.beforeSandbox(() => disconnect()),
    [deployments?.beforeSandbox, wallet, config],
  );
  useEffect(() => {
    if (initialWallet) {
      rememberWallet(initialWallet, initialWallet.kind, config);
      return;
    }
    let active = true;
    const started = epoch.current;
    void restoreWallet(config)
      .then((link) => {
        if (active && epoch.current === started) setWallet(link);
      })
      .finally(() => {
        if (active) setRestoring(false);
      });
    return () => {
      active = false;
    };
  }, [config, initialWallet]);
  useEffect(() => {
    if (!wallet) {
      setChain("");
      return;
    }
    let active = true;
    const events = wallet.walletEvents;
    const provider = events as {
      request?: (args: { method: string }) => Promise<unknown>;
    };
    const showChain = (id: unknown) => {
      if (!active || (typeof id !== "string" && typeof id !== "number")) return;
      const n = Number(id);
      if (Number.isSafeInteger(n) && n > 0)
        setChain(n === 1 ? "Ethereum" : `Chain ${n}`);
    };
    void provider
      ?.request?.({ method: "eth_chainId" })
      .then(showChain)
      .catch(() => {});
    const accountChanged = (accounts: unknown) => {
      if (!Array.isArray(accounts)) return;
      if (
        typeof accounts[0] === "string" &&
        accounts[0].toLowerCase() === wallet.address.toLowerCase()
      )
        return;
      epoch.current++;
      forgetWallet();
      setWallet(null);
      setError(
        en(
          "Your wallet account changed. Reconnect to continue with the selected account.",
        ),
      );
    };
    const disconnected = () => {
      epoch.current++;
      forgetWallet();
      setWallet(null);
    };
    events?.on?.("accountsChanged", accountChanged);
    events?.on?.("chainChanged", showChain);
    events?.on?.("disconnect", disconnected);
    return () => {
      active = false;
      events?.removeListener?.("accountsChanged", accountChanged);
      events?.removeListener?.("chainChanged", showChain);
      events?.removeListener?.("disconnect", disconnected);
    };
  }, [wallet]);
  async function disconnect() {
    epoch.current++;
    setBusy(true);
    setError("");
    try {
      if (wallet?.disconnect) await wallet.disconnect();
      await disconnectRememberedWallet(config);
      setWallet(null);
    } catch (error) {
      setError(walletError(error));
    } finally {
      setBusy(false);
    }
  }
  async function enterSandbox() {
    const demo = deployments?.catalog.deployments.find(
      (entry) => entry.preview && entry.chainId === 1,
    );
    if (demo) await deployments!.select(demo.deploymentId);
  }
  const [page, setPage] = useState<Page>("overview");
  const [years, setYears] = useState(0.5);
  const [monthly, setMonthly] = useState(0);
  const {
    rates,
    loading,
    online,
    now: ratesNow,
    retry,
  } = usePreviewRates(config);
  const openConnect = () => {
    epoch.current++;
    setError("");
    setModal(true);
  };
  const navigate = (next: Page) => setPage(next);
  const rateText = (symbol: string) => {
    const rate = rates.find(
      (rate) =>
        rate.symbol === symbol && Date.now() - rate.fetchedAt < RATE_SAVED_AGE,
    );
    if (!rate) return loading ? en("Loading…") : en("Unavailable");
    const percent = (apyFromApr(rate.apr) * 100).toFixed(2);
    return Date.now() - rate.fetchedAt >= RATE_FRESH_AGE
      ? t("{percent}% · saved", { percent })
      : `${percent}%`;
  };
  const unavailable = wallet
    ? t("Your private account will appear here when a live pool is available.")
    : t("Connect your wallet to view your private account.");
  const emptyPanel = (title: string, description = unavailable) => (
    <section className="panel overview-empty">
      <div className="panel-heading">
        <h2>{title}</h2>
      </div>
      <div>
        <LockKeyhole size={25} />
        <p>{description}</p>
      </div>
    </section>
  );
  const publicRates = (
    <section className="panel overview-rates">
      <div className="panel-heading">
        <h2>{t("Live supply rates")}</h2>
        <span className="tag">{config.chainName}</span>
      </div>
      <p className="fine-print">
        {t("Aave supply rates; SEAL takes no fee on yield.")}
      </p>
      {config.tokens.map((token) => (
        <div className="overview-rate" key={token.symbol}>
          <TokenBadge symbol={token.symbol} />
          <strong>{token.symbol}</strong>
          <span>
            <FinancialValue loading={rateText(token.symbol) === "Loading…"}>
              {say(rateText(token.symbol))}
            </FinancialValue>
          </span>
        </div>
      ))}
      <PublicRateStatus
        rates={rates}
        expected={config.tokens.length}
        loading={loading}
        online={online}
        now={ratesNow}
        retry={retry}
      />
    </section>
  );
  return (
    <>
      <AppShell
        config={config}
        sandbox={false}
        page={page}
        onNavigate={navigate}
        walletButton={
          wallet ? (
            <ConnectedWalletButton
              wallet={wallet}
              chain={
                chain.startsWith("Chain ")
                  ? t("Chain {id}", { id: chain.slice(6) })
                  : chain
              }
              busy={busy}
              disconnect={disconnect}
            />
          ) : (
            <ConnectWalletButton
              disabled={restoring}
              onClick={openConnect}
              checking={restoring}
            />
          )
        }
      >
        {!wallet && page === "overview" && (
          <section
            className="overview-access"
            aria-label={t("Account connection")}
          >
            <div>
              <span className="real-mode-badge">
                <ShieldCheck size={14} />
                {t("Real account")}
              </span>
              <p>
                {t(
                  "Connect a wallet to view your balances, or try the sandbox with demo funds.",
                )}
              </p>
            </div>
            <button
              className="button secondary"
              disabled={restoring || busy}
              onClick={() => void enterSandbox()}
            >
              <FlaskConical size={17} />
              {t("Try sandbox")}
            </button>
          </section>
        )}
        {error && (
          <Modal title={t("Wallet request")} compact close={() => setError("")}>
            <ActionError message={error} />
          </Modal>
        )}
        {page === "overview" && (
          <>
            <div className="overview-top">
              <BalanceCard
                balance={0}
                interactiveHighlight
                fetchedAt={0}
                holdingsKey="unavailable"
                disconnected={!wallet}
                valuationComplete={false}
                mainnetRates
                assetLabel={plural(
                  config.tokens.length,
                  "# supported assets",
                  "# supported assets",
                )}
                rates={Object.fromEntries(
                  config.tokens
                    .filter((token) => token.mode !== "idle")
                    .slice(0, 2)
                    .map((token) => [token.symbol, rateText(token.symbol)]),
                )}
                status={
                  wallet
                    ? t("Wallet connected · account balances unavailable")
                    : t("Connect your wallet to view your balance")
                }
              />
              <section className="peace-card">
                <FlowingBackground variant="illustration" />
                <div className="peace-text">
                  <span className="tag">
                    <LockKeyhole size={12} />
                    {wallet ? t("PRIVATE SAVINGS") : t("GET STARTED")}
                  </span>
                  <h2>
                    {wallet
                      ? t("Save and send privately.")
                      : t("Your first private transfer.")}
                  </h2>
                  <p>
                    {wallet
                      ? t(
                          "Mainnet deposits are not yet available. Explore private savings and payments in the sandbox.",
                        )
                      : t(
                          "Try private savings and payments with demo funds. No wallet needed.",
                        )}
                  </p>
                  <a
                    className="text-button"
                    href={sandboxPathForChain(config.chainId)}
                    onClick={(event) => {
                      event.preventDefault();
                      void enterSandbox();
                    }}
                  >
                    {t("Start sandbox")} <ArrowRight size={15} />
                  </a>
                </div>
                <img
                  src={illustrations.overview}
                  className="mascot privacy-mascot"
                  alt={t("SEAL with a stack of tokens")}
                  width="260"
                  height="260"
                />
              </section>
            </div>
            <div className="overview-middle">
              <GrowthPanel
                principal={0}
                years={years}
                onYearsChange={setYears}
                monthly={monthly}
                onMonthlyChange={setMonthly}
                onReveal={openConnect}
              />
              {publicRates}
            </div>
            {emptyPanel(
              t("Recent activity"),
              wallet
                ? t(
                    "Transactions will appear here when a live pool is available.",
                  )
                : t("Connect your wallet to view your activity."),
            )}
          </>
        )}
        {page === "pool" && publicRates}
        {page === "swap" && (
          <SwapPage config={config} disabled open={openConnect} />
        )}
        {["notes", "activity"].includes(page) &&
          emptyPanel(say(navigation.find((item) => item.page === page)!.label))}
        {page === "settings" && (
          <div className="overview-settings-grid">
            <section className="panel overview-settings">
              <h2>{t("Appearance")}</h2>
              <p>{t("Choose how SEAL looks on this device.")}</p>
              <AppearanceControl value={theme} onChange={setTheme} />
            </section>
            <AdvancedProofBenchmarks />
          </div>
        )}
        <section
          className="deployment-notice"
          aria-label={t("Release availability")}
        >
          <LockKeyhole size={20} />
          <div>
            <h2>{t("Real deposits aren’t available in this release.")}</h2>
            <p>
              {t(
                "Wallet connection is available. Deposits, private transfers, and receiving payments will open when the hosted pool is ready.",
              )}
            </p>
          </div>
        </section>
      </AppShell>
      {modal && (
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
            close={() => setModal(false)}
            connected={(link) => {
              epoch.current++;
              setWallet(link);
              setModal(false);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
