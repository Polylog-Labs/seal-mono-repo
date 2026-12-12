import type { ReactNode } from "react";
import type { Config } from "../types";
import { MainnetReferenceYields } from "./MainnetReferenceYields";
import {
  ArrowUpRight,
  Eye,
  EyeOff,
  Info,
  Layers3,
  Lock,
  LockKeyhole,
  TrendingUp,
} from "lucide-react";
import { AnimatedBalance, LiveBalance } from "../LiveBalance";
import { FinancialValue } from "./FinancialValue";
import { apyFromApr, money } from "../math";
import type { SimulatedBalanceDisplay } from "../balance-display";
import { FlowingBackground } from "./FlowingBackground";
import { useCardHighlight } from "../use-card-highlight";
import type { BalanceSync } from "../overview-status";
import { en, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";
import "./balance-card.css";

/** Under the balance while the account syncs: a pulsing dot and a word anyone can read. */
function SyncBadge() {
  return (
    <span
      className="balance-sync"
      role="status"
      data-testid="balance-sync"
      aria-label={t("Syncing balance")}
    >
      <span className="sync-dot" aria-hidden="true" />
      {t("Syncing")}
    </span>
  );
}

/** What the yield is based on, as one sentence with its link. */
function RateBasis({
  testnet,
  pool,
  noFee,
  source,
}: {
  testnet: boolean;
  pool: boolean;
  noFee: boolean;
  source: string;
}) {
  const props = {
    values: { source },
    tags: {
      a: (text: string) => (
        <a
          href="https://app.aave.com/"
          target="_blank"
          rel="noopener noreferrer"
        >
          {text} <ArrowUpRight size={11} />
        </a>
      ),
    },
  };
  if (!pool)
    return testnet ? (
      <Rich
        text="Testnet rate, not indicative of mainnet returns. Based on <a>{source}</a>"
        {...props}
      />
    ) : (
      <Rich text="Variable APY, based on <a>{source}</a>" {...props} />
    );
  if (noFee)
    return testnet ? (
      <Rich
        text="Testnet rate, not indicative of mainnet returns. Based on <a>{source}</a>. SEAL takes no fee on yield."
        {...props}
      />
    ) : (
      <Rich
        text="Variable APY, based on <a>{source}</a>. SEAL takes no fee on yield."
        {...props}
      />
    );
  return testnet ? (
    <Rich
      text="Testnet rate, not indicative of mainnet returns. Based on <a>{source}</a>."
      {...props}
    />
  ) : (
    <Rich text="Variable APY, based on <a>{source}</a>." {...props} />
  );
}

export function BalanceCard({
  balance,
  apr,
  fetchedAt,
  holdingsKey,
  hidden = false,
  onToggle,
  status,
  fresh = false,
  rates,
  disconnected = false,
  demo = false,
  mainnetRates = demo,
  testnet = false,
  referenceConfig,
  pool = false,
  stablecoinOnly = false,
  assetLabel = en("2 assets"),
  totalUsd = false,
  partial = false,
  netApy,
  dailyYieldUsd,
  valuationComplete = true,
  valuationNote,
  balanceLabel,
  loading: pending = false,
  ratesLoading = false,
  unavailable = false,
  unavailableLabel = en("Balance not synced"),
  locked = false,
  onLockedClick,
  rateSource,
  exampleRate = false,
  displayApr,
  paused = false,
  simulation,
  interactiveHighlight = false,
  account,
  sync,
}: {
  balance: number;
  apr?: number;
  fetchedAt: number;
  holdingsKey: string;
  hidden?: boolean;
  onToggle?: () => void;
  status: string;
  fresh?: boolean;
  rates?: Record<string, string>;
  disconnected?: boolean;
  demo?: boolean;
  mainnetRates?: boolean;
  testnet?: boolean;
  referenceConfig?: Config;
  pool?: boolean;
  stablecoinOnly?: boolean;
  assetLabel?: string;
  totalUsd?: boolean;
  partial?: boolean;
  netApy?: number;
  dailyYieldUsd?: number;
  /** False while there is no USD figure yet: the figure keeps its loading state. */
  valuationComplete?: boolean;
  valuationNote?: string;
  balanceLabel?: string;
  loading?: boolean;
  /** The balance shows, but an earning position's rate was never read yet: the APY and the
   * daily estimate keep their loading state. */
  ratesLoading?: boolean;
  unavailable?: boolean;
  unavailableLabel?: string;
  /** No account is open: the card keeps its layout, with a lock for figures. */
  locked?: boolean;
  /** Opens or unlocks the account from the locked balance. */
  onLockedClick?: () => void;
  rateSource?: string;
  exampleRate?: boolean;
  /** Public TVL grows before the account yield fee is collected. */
  displayApr?: number;
  paused?: boolean;
  simulation?: Pick<SimulatedBalanceDisplay, "value">;
  interactiveHighlight?: boolean;
  /** The account's own header (its picture, name and address) in place of the generic title. */
  account?: ReactNode;
  /**
   * An open account's sync (`balanceSync`): a pulsing dot beside the balance while it syncs,
   * a steady one in the status line once synced. Without it, `fresh` colours the status dot.
   */
  sync?: BalanceSync;
}) {
  const highlight = useCardHighlight<HTMLElement>(interactiveHighlight);
  const syncing = sync === "syncing" && !locked;
  const live = sync ? sync === "synced" : fresh;
  const simulatedReserve = Boolean(referenceConfig?.testAssets);
  const animate =
    !pending &&
    !unavailable &&
    valuationComplete &&
    !paused &&
    (disconnected || (apr !== undefined && Number.isFinite(apr)));
  const loading = pending;
  const rateEntries = Object.entries(rates ?? {});
  const assetApy = (asset: string) =>
    testnet
      ? t("{asset} testnet APY", { asset })
      : t("{asset} net APY", { asset });
  const skeleton = (
    <div
      className="live-balance balance-loading"
      data-testid={pool ? "pool-balance-skeleton" : "private-balance-skeleton"}
      role="status"
    >
      <span className="visually-hidden">
        {t("Loading balance and yield together")}
      </span>
      <span
        className="balance-skeleton balance-skeleton-amount"
        aria-hidden="true"
      />
    </div>
  );
  const figure =
    disconnected && !hidden && !pool ? (
      <LiveBalance
        value={0}
        hidden={false}
        label={t("Available private balance")}
      />
    ) : loading ? (
      skeleton
    ) : locked && onLockedClick ? (
      <button
        type="button"
        className="balance-locked"
        data-testid={pool ? "pool-balance" : "private-balance"}
        onClick={onLockedClick}
      >
        <Lock aria-hidden="true" />
        {say(unavailableLabel)}
      </button>
    ) : locked ? (
      <p
        className="balance-locked"
        data-testid={pool ? "pool-balance" : "private-balance"}
      >
        <Lock aria-hidden="true" />
        {say(unavailableLabel)}
      </p>
    ) : unavailable && !hidden ? (
      // No balance is known at all (none saved, and no sync has read one).
      <div
        className="live-balance balance-unavailable"
        data-testid={pool ? "pool-balance" : "private-balance"}
        aria-label={say(unavailableLabel)}
      >
        {pool ? "—" : disconnected ? "$0.000000" : say(unavailableLabel)}
      </div>
    ) : !valuationComplete && !hidden ? (
      pool ? (
        // The pool's total shows from current quotes only.
        <div
          className="live-balance balance-unavailable"
          data-testid="pool-balance"
          aria-label={t("Pool value awaiting prices")}
        >
          —
        </div>
      ) : (
        // No USD figure yet (an account never valued, waiting for a first price): its loading
        // state, never a "valuation unavailable" message or a list of token amounts.
        skeleton
      )
    ) : (
      <AnimatedBalance
        balance={balance}
        apr={displayApr ?? apr ?? 0}
        fetchedAt={fetchedAt}
        holdingsKey={holdingsKey}
        simulated={demo || disconnected}
        simulation={demo ? simulation : undefined}
        enabled={animate}
        hidden={hidden}
        syncing={syncing}
        label={
          pool
            ? demo
              ? t("Example pool value")
              : t("Total pool balance")
            : demo
              ? t("Example balance with simulated earnings")
              : undefined
        }
        testId={pool ? "pool-balance" : "private-balance"}
      />
    );
  // Phones group the figures under the balance. Keep the saved balance status and any
  // missing price notice visible while the account syncs.
  const summaryPending = loading || ratesLoading;
  const summary =
    !pool &&
    !locked &&
    !unavailable &&
    !disconnected &&
    (summaryPending || apr !== undefined);
  const summaryRate = `${((netApy ?? apyFromApr(apr ?? 0)) * 100).toFixed(2)}%`;
  return (
    <section
      ref={highlight}
      className={`balance-card ${pool ? "pool-balance-card" : ""}${summary ? " has-summary" : ""}`}
      aria-busy={loading}
    >
      <FlowingBackground variant={pool ? "pool" : "account"} />
      <div className="card-top">
        {account ?? (
          <>
            <div className="card-account-icon">
              <Layers3 size={23} />
            </div>
            <div>
              <h2>{pool ? t("SEAL") : t("Private savings account")}</h2>
              <span>
                {say(assetLabel)}
                {demo ? ` · ${t("Demo account")}` : ""}
              </span>
            </div>
          </>
        )}
        {onToggle && (
          <button
            className="icon-button balance-visibility"
            aria-label={hidden ? t("Show balance") : t("Hide balance")}
            aria-pressed={hidden}
            onClick={onToggle}
          >
            {hidden ? <EyeOff size={22} /> : <Eye size={22} />}
          </button>
        )}
      </div>
      <div className="balance-label">
        {(balanceLabel !== undefined ? say(balanceLabel) : undefined) ??
          (pool
            ? demo
              ? t("Example total value locked")
              : t("Total value locked · USD")
            : demo
              ? t("Your example balance")
              : partial
                ? t("Confirmed funds · USD · account scan pending")
                : totalUsd
                  ? t("Your total balance · USD")
                  : stablecoinOnly
                    ? t("Your USD stablecoin balance")
                    : t("Your available balance"))}{" "}
        <span
          title={
            demo
              ? t("Example assets in an interactive demo. No real funds.")
              : t(
                  "Your balance is calculated privately in your browser. Deposits and withdrawals are public. Extra decimals show estimated interest.",
                )
          }
        >
          <Info size={14} />
        </span>
      </div>
      {sync ? (
        <div className="balance-figure">
          {figure}
          {syncing && <SyncBadge />}
        </div>
      ) : (
        figure
      )}
      {summary && (
        <p className="balance-summary">
          {summaryPending ? (
            <>
              <span className="is-loading" aria-hidden="true" />
              <span className="is-loading" aria-hidden="true" />
            </>
          ) : (
            <>
              <span>
                <TrendingUp size={15} aria-hidden="true" />
                {testnet
                  ? t("{rate} testnet APY", { rate: summaryRate })
                  : t("{rate} APY", { rate: summaryRate })}
              </span>
              <span>
                {hidden
                  ? t("•••• a day")
                  : t("+{amount} a day", {
                      amount: money(
                        dailyYieldUsd ?? (balance * (apr ?? 0)) / 365,
                        2,
                      ),
                    })}
              </span>
            </>
          )}
          <span>
            <LockKeyhole size={14} aria-hidden="true" />
            {demo ? t("Demo") : t("Shielded")}
          </span>
        </p>
      )}
      {!loading && !locked && valuationNote && (
        <p className="balance-valuation-note">{say(valuationNote)}</p>
      )}
      <div className="earning-status">
        {loading ? (
          <span
            className="balance-skeleton balance-skeleton-status"
            aria-hidden="true"
          />
        ) : (
          <>
            {/* While it syncs, the pulsing dot beside the balance says so. */}
            {!syncing && (
              <span className={`status-dot ${!live ? "idle" : ""}`} />
            )}
            {say(status)}
            {!demo && !unavailable && !locked && balance > 0 && (
              <span className="estimated-label">{t("estimated balance")}</span>
            )}
            {demo && !unavailable && balance > 0 && (apr || 0) > 0 && (
              <span className="estimated-label">{t("simulated earnings")}</span>
            )}
          </>
        )}
      </div>
      {/* Grows so the yield figures and their note sit at the card's bottom. */}
      <div className="balance-card-spacer" aria-hidden="true" />
      {testnet && referenceConfig && !locked ? (
        <MainnetReferenceYields config={referenceConfig} />
      ) : (
        <div className="balance-card-bottom">
          <div>
            <span>
              {!loading && disconnected
                ? assetApy(rateEntries[0]?.[0] ?? t("Asset"))
                : testnet
                  ? t("Testnet net APY")
                  : pool
                    ? t("Weighted net APY")
                    : totalUsd
                      ? t("Total portfolio APY")
                      : t("Current net APY")}
            </span>
            <strong>
              {loading ||
              (ratesLoading && !locked && !unavailable && !disconnected) ? (
                <span
                  className="balance-skeleton balance-skeleton-stat"
                  aria-hidden="true"
                />
              ) : disconnected ? (
                <FinancialValue loading={rateEntries[0]?.[1] === "Loading…"}>
                  {say(rateEntries[0]?.[1] || "—")}
                </FinancialValue>
              ) : locked || unavailable || apr === undefined ? (
                "—"
              ) : (
                `${((netApy ?? apyFromApr(apr)) * 100).toFixed(2)}%`
              )}
            </strong>
          </div>
          <div>
            <span>
              {!loading && disconnected
                ? rateEntries[1]
                  ? assetApy(rateEntries[1][0])
                  : t("SEAL deposit fee")
                : testnet
                  ? t("Testnet estimate per day")
                  : t("Estimated per day")}
            </span>
            <strong>
              {loading ? (
                <span
                  className="balance-skeleton balance-skeleton-stat"
                  aria-hidden="true"
                />
              ) : disconnected ? (
                <FinancialValue loading={rateEntries[1]?.[1] === "Loading…"}>
                  {say(rateEntries[1]?.[1] || "0%")}
                </FinancialValue>
              ) : hidden || locked ? (
                "••••"
              ) : ratesLoading && !unavailable ? (
                <span
                  className="balance-skeleton balance-skeleton-stat"
                  aria-hidden="true"
                />
              ) : unavailable || apr === undefined ? (
                "—"
              ) : (
                money(dailyYieldUsd ?? (balance * apr) / 365, pool ? 2 : 4)
              )}
            </strong>
          </div>
          {!pool && (
            <div>
              <span>{t("Privacy")}</span>
              <strong className="card-private">
                <LockKeyhole size={15} />
                {demo ? t("Demo") : locked ? t("Locked") : t("Shielded")}
              </strong>
            </div>
          )}
        </div>
      )}
      {!simulatedReserve && !locked && (
        <div className="yield-disclosure">
          {exampleRate ? (
            <span>{say(rateSource ?? "")}</span>
          ) : (
            <>
              <RateBasis
                testnet={testnet}
                pool={pool}
                noFee={mainnetRates}
                source={
                  rateSource !== undefined
                    ? say(rateSource)
                    : mainnetRates
                      ? t("Aave V3 · Ethereum mainnet")
                      : t("Aave supply rates")
                }
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}
