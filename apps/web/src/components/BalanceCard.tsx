import type { ReactNode } from "react";
import type { Config } from "../types";
import { LegalLinks } from "./LegalLinks";
import { DesktopBalanceSummary } from "./DesktopBalanceSummary";
import { MobileBalanceSummary } from "./MobileBalanceSummary";
import { appShell } from "../platform/shell";
import {
  useMobileLayout,
  usePhoneLayout,
} from "../../../shared/use-phone-layout";
import {
  ArrowRight,
  Eye,
  EyeOff,
  Info,
  Layers3,
  Lock,
  RotateCcw,
} from "lucide-react";
import { AnimatedBalance, LiveBalance } from "../LiveBalance";
import { apyFromApr } from "../math";
import type { SimulatedBalanceDisplay } from "../balance-display";
import { FlowingBackground } from "./FlowingBackground";
import { useCardHighlight } from "../use-card-highlight";
import type { BalanceSync } from "../overview-status";
import { en, say, t } from "../../../shared/i18n/core";
import "./balance-card.css";

/** A pulsing dot and a label while the account syncs. */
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

export interface BalanceCardProps {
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
  /** A failed first sync needs a retry in reach of the missing balance. */
  unavailableAction?: ReactNode;
  /** No account is open: the card keeps its layout, with a lock for figures. */
  locked?: boolean;
  /** Opens or unlocks the account from the locked balance. */
  onLockedClick?: () => void;
  /** First visit only. Open signup directly without asking for a deposit. */
  welcome?: {
    desktop: boolean;
    create: () => void;
    restore: () => void;
    disabled: boolean;
  };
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
}

export function BalanceCard(props: BalanceCardProps) {
  const {
    balance,
    apr,
    fetchedAt,
    holdingsKey,
    hidden = false,
    onToggle,
    status,
    fresh = false,
    disconnected = false,
    demo = false,
    testnet = false,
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
    loading = false,
    ratesLoading = false,
    unavailable = false,
    unavailableLabel = en("Balance not synced"),
    locked = false,
    onLockedClick,
    welcome,
    displayApr,
    paused = false,
    simulation,
    interactiveHighlight = false,
    account,
    sync,
  } = props;
  const syncing = sync === "syncing" && !locked;
  const live = sync ? sync === "synced" : fresh;
  const animate =
    !loading &&
    !unavailable &&
    valuationComplete &&
    !paused &&
    (disconnected || (apr !== undefined && Number.isFinite(apr)));
  // A first sync has no saved figure, so loading and unavailable can both be true.
  // Keep the open account's layout until the sync actually fails.
  const phone = usePhoneLayout();
  const mobile = useMobileLayout();
  const highlight = useCardHighlight<HTMLElement>(
    interactiveHighlight && !mobile,
  );
  const compact =
    phone &&
    !pool &&
    !locked &&
    !disconnected &&
    (loading || (!unavailable && (ratesLoading || apr !== undefined)));
  const showStatus = !loading || (compact && demo);
  const simulatedEarnings = demo && balance > 0 && (apr ?? 0) > 0;
  const priceNotice =
    compact && !valuationComplete && !hidden && !loading && valuationNote;
  const skeleton = (
    <div
      className="live-balance balance-loading"
      data-testid={pool ? "pool-balance-skeleton" : "private-balance-skeleton"}
      role="status"
    >
      <span className="visually-hidden">
        {t("Loading balance and yield together")}
      </span>
      {priceNotice ? (
        <span className="balance-valuation-note">{say(priceNotice)}</span>
      ) : (
        <span
          className="balance-skeleton balance-skeleton-amount"
          aria-hidden="true"
        />
      )}
    </div>
  );
  const firstVisit = locked && !loading && !pool && welcome;
  const figure =
    disconnected && !hidden && !pool ? (
      <LiveBalance
        value={0}
        hidden={false}
        label={t("Available private balance")}
      />
    ) : loading || (pool && (unavailable || !valuationComplete)) ? (
      skeleton
    ) : firstVisit ? (
      <div className="balance-welcome">
        {!firstVisit.desktop && (
          <h3 data-testid="private-balance">{say(unavailableLabel)}</h3>
        )}
        <button
          type="button"
          onClick={firstVisit.create}
          disabled={firstVisit.disabled}
        >
          {firstVisit.desktop ? t("Create account") : t("Get started")}{" "}
          <ArrowRight size={17} aria-hidden="true" />
        </button>
      </div>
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
        data-testid="private-balance"
      >
        {say(unavailableLabel)}
      </div>
    ) : !valuationComplete && !hidden ? (
      skeleton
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
        syncing={syncing && !paused}
        label={
          pool
            ? demo
              ? t("Example pool value")
              : t("Total pool balance")
            : simulatedEarnings
              ? t("Example balance with simulated earnings")
              : demo
                ? t("Your example balance")
                : undefined
        }
        testId={pool ? "pool-balance" : "private-balance"}
      />
    );
  const rate =
    apr === undefined
      ? undefined
      : `${((netApy ?? apyFromApr(apr)) * 100).toFixed(2)}%`;
  const daily = dailyYieldUsd ?? (balance * (apr ?? 0)) / 365;
  return (
    <section
      ref={highlight}
      className={`balance-card ${pool ? "pool-balance-card" : ""}`}
      data-overview-balance={
        (interactiveHighlight && !locked && !firstVisit) || undefined
      }
      aria-busy={loading}
    >
      <FlowingBackground variant={pool ? "pool" : "account"} />
      <div className="card-top">
        {firstVisit ? (
          <>
            <img
              className="balance-welcome-art"
              src="/illustrations/seal-privacy.webp"
              alt=""
              width={84}
              height={84}
            />
            <h2>{t("Save, swap and send privately")}</h2>
          </>
        ) : (
          (account ?? (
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
          ))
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
              : appShell || mobile
                ? t(
                    "Your balance is calculated on this device. Deposits and withdrawals are public.",
                  )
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
      {compact && (!demo || balance > 0) && (
        <MobileBalanceSummary
          rate={loading || ratesLoading ? undefined : rate}
          daily={daily}
          hidden={hidden}
          demo={demo}
          testnet={testnet}
        />
      )}
      {showStatus && !locked && !priceNotice && valuationNote && (
        <p className="balance-valuation-note">{say(valuationNote)}</p>
      )}
      <div className="earning-status">
        {firstVisit ? (
          <button
            type="button"
            className="balance-restore"
            disabled={firstVisit.disabled}
            onClick={firstVisit.restore}
          >
            <RotateCcw size={15} aria-hidden="true" /> {say(status)}
          </button>
        ) : !showStatus ? (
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
            {simulatedEarnings && !unavailable && (
              <span className="estimated-label">{t("simulated earnings")}</span>
            )}
          </>
        )}
      </div>
      {firstVisit && <LegalLinks />}
      {props.unavailableAction ||
        (!compact && !firstVisit && !((mobile || appShell) && locked) && (
          <DesktopBalanceSummary {...props} rate={rate} daily={daily} />
        ))}
    </section>
  );
}
