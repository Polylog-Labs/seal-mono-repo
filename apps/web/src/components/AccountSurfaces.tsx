import { LegalLinks } from "./LegalLinks";
import { CloseLabel } from "./CloseLabel";
import { useId, useState, type ReactNode } from "react";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  CirclePlay,
  ExternalLink,
  FlaskConical,
  KeyRound,
  RotateCcw,
  Lock,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import { illustrations } from "../../../shared/illustrations";
import { SealMascot } from "../SealMascot";
import type { TokenSymbol } from "../types";
import type { Appearance } from "../use-theme";
import { AppearanceControl } from "./AppearanceControl";
import { FlowingBackground } from "./FlowingBackground";
import { Modal } from "./Modal";
import { IntentTimeoutSetting } from "./IntentTimeoutSetting";
import { PaymentSoundSetting } from "./PaymentSoundSetting";
import { AutoCollectSetting } from "./AutoCollectSetting";
import { LanguageSetting, SettingsSections } from "./SettingsPage";
import { usePhonePage } from "../../../shared/use-phone-layout";
import { iPhoneApp } from "../platform/shell";
import { TokenBadge, TokenPair } from "./TokenBadge";
import { currentLocale, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";
import { selectAccountDeployment } from "../config";
import { networkName } from "../network";
import { NetworkLogo } from "../NetworkMenu";
import { useDeployments } from "../deployment-context";
import { tokenIcons } from "../../../shared/token-icons";
import "./account-surfaces.css";
import "./overview.css";

/** A row's token, when its logo is known: deposits, transfers and payments show it. */
const rowToken = (asset?: string) =>
  asset && asset in tokenIcons ? (asset as TokenSymbol) : undefined;

/**
 * The overview's side card: one message at a time, chosen by
 * `overviewStatus` (unlock, a payment to collect, rare news, your privacy).
 */
export function AccountWelcome({
  title,
  description,
  badge,
  action,
  stats,
  illustration = illustrations.overview,
  onDismiss,
  allClear = false,
}: {
  title: string;
  description: string;
  badge?: string;
  action: ReactNode;
  stats?: { label: string; value: string }[];
  illustration?: string;
  onDismiss?: () => void;
  allClear?: boolean;
}) {
  return (
    <section
      className="peace-card"
      data-all-clear={allClear || undefined}
      aria-live="polite"
    >
      <FlowingBackground variant="illustration" />
      <div className="peace-text">
        {badge && (
          <span className="tag">
            <ShieldCheck size={12} />
            {say(badge)}
          </span>
        )}
        {onDismiss && (
          <button
            type="button"
            className="icon-button peace-dismiss"
            aria-label={t("Dismiss")}
            onClick={onDismiss}
          >
            <CloseLabel size={16} dismiss />
          </button>
        )}
        <h2>{say(title)}</h2>
        <p>{say(description)}</p>
        {stats && stats.length > 0 && (
          <dl className="peace-stats">
            {stats.map(({ label, value }) => (
              <div key={label}>
                <dt>{say(label)}</dt>
                <dd>{say(value)}</dd>
              </div>
            ))}
          </dl>
        )}
        {action}
      </div>
      <img
        key={illustration}
        src={illustration}
        className="mascot privacy-mascot"
        alt=""
        width="260"
        height="260"
        fetchPriority="high"
      />
    </section>
  );
}

export function RestoreAccountButton({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="signup-restore"
      disabled={disabled}
      onClick={onClick}
    >
      <RotateCcw size={17} aria-hidden="true" /> {t("Restore account")}
    </button>
  );
}

export function AccountSignup({
  disabled,
  open,
  viewPool,
}: {
  disabled: boolean;
  open: (panel: "create" | "restore") => void;
  viewPool: (deploymentId: string) => Promise<void>;
}) {
  return (
    <section className="account-signup" aria-labelledby="signup-title">
      <div className="signup-intro">
        <div className="signup-brand">
          <img
            src="/illustrations/seal-privacy.webp"
            alt=""
            width="74"
            height="74"
          />
          <span>
            seal<span className="brand-dot">.</span>
          </span>
        </div>
        <h1 id="signup-title">{t("Save, swap, and send privately")}</h1>
        <p className="signup-purpose">
          {t(
            "Your SEAL account holds your private balance and gives you an address to receive payments. No email or wallet needed.",
          )}
        </p>
      </div>
      <div className="signup-options">
        <div className="signup-actions">
          <button
            type="button"
            className="signup-create"
            disabled={disabled}
            onClick={() => open("create")}
          >
            {t("Create account")} <ArrowRight size={18} aria-hidden="true" />
          </button>
          <RestoreAccountButton
            disabled={disabled}
            onClick={() => open("restore")}
          />
        </div>
        <SandboxSwitch
          placement="signup"
          disabled={disabled}
          viewPool={viewPool}
        />
        <LegalLinks />
      </div>
    </section>
  );
}

/** Use only the networks this build offers. A demo-only build has no account to return to. */
function SandboxSwitch({
  disabled,
  placement,
  viewPool,
}: {
  disabled: boolean;
  placement: "welcome" | "signup" | "account" | "sandbox";
  viewPool?: (deploymentId: string) => Promise<void>;
}) {
  const deployments = useDeployments();
  const [switching, setSwitching] = useState(false);
  const [failed, setFailed] = useState(false);
  const description = useId();
  if (!deployments) return null;
  const leaving = placement === "sandbox";
  const next = leaving
    ? selectAccountDeployment(deployments.catalog, "")
    : deployments.catalog.deployments.find(
        (entry) => entry.preview && entry.chainId === 1,
      );
  const action = (select: () => Promise<void>) => ({
    disabled: disabled || switching,
    "aria-describedby": description,
    onClick: async () => {
      setSwitching(true);
      setFailed(false);
      try {
        await select();
      } catch {
        setFailed(true);
      } finally {
        setSwitching(false);
      }
    },
  });
  const failure = failed && (
    <p role="alert">{t("Couldn’t switch networks. Try again.")}</p>
  );
  if (placement === "signup" && viewPool) {
    const pools = [1, 8453]
      .map((chainId) =>
        deployments.catalog.deployments.find(
          (entry) =>
            entry.chainId === chainId &&
            !entry.preview &&
            !entry.local &&
            entry.sealPool,
        ),
      )
      .filter((entry) => entry !== undefined);
    if (!next && !pools.length) return null;
    return (
      <>
        <div className="signup-explore">
          {next && (
            <button
              type="button"
              className="signup-sandbox"
              aria-label={t("Try sandbox mode")}
              {...action(() => deployments.select(next.deploymentId))}
            >
              <CirclePlay size={18} aria-hidden="true" />
              {pools.length ? t("Sandbox") : t("Try sandbox mode")}
            </button>
          )}
          {pools.map((pool) => {
            const network = say(networkName(pool));
            return (
              <button
                type="button"
                key={pool.deploymentId}
                aria-label={t("View pool activity on {network}", { network })}
                {...action(() => viewPool(pool.deploymentId))}
              >
                <NetworkLogo chainId={pool.chainId} />
                {network}
              </button>
            );
          })}
        </div>
        <span className="signup-demo-hint" id={description}>
          {!next
            ? t("Pool activity")
            : pools.length
              ? t(
                  "Try demo funds in Sandbox or view public pool activity. No account needed.",
                )
              : t("Explore with demo funds. No account needed.")}
        </span>
        {failure}
      </>
    );
  }
  if (!next || (leaving && next.preview)) return null;
  const label = leaving
    ? t("Switch to {network}", { network: say(networkName(next)) })
    : t("Try sandbox");
  const detail = leaving
    ? t("Example assets in an interactive demo. No real funds.")
    : t("Try private savings and payments with demo funds. No wallet needed.");
  const sandbox = action(() => deployments.select(next.deploymentId));
  return (
    <>
      {placement === "welcome" ? (
        <button
          className="try-sandbox"
          type="button"
          aria-label={label}
          {...sandbox}
        >
          <CirclePlay aria-hidden="true" size={21} />
          <span>
            <strong>{label}</strong>
            <span id={description}>{detail}</span>
          </span>
          <ChevronRight aria-hidden="true" size={17} />
        </button>
      ) : (
        <div className="setting-row">
          <div>
            <strong>{t("Sandbox")}</strong>
            <p id={description}>{detail}</p>
          </div>
          <button type="button" className="button secondary" {...sandbox}>
            {label}
          </button>
        </div>
      )}
      {failure}
    </>
  );
}

/** Keep recovery and the sandbox available alongside the signup card. */
export function FirstVisit({
  testnet,
  open,
  disabled,
}: {
  testnet: boolean;
  open: () => void;
  disabled: boolean;
}) {
  const options = (
    <button className="text-button" disabled={disabled} onClick={open}>
      <span>
        <Rich
          text="Already have an account? <a>Open or restore it</a>"
          tags={{
            a: (text) => <span className="peace-link-action">{text}</span>,
          }}
        />
      </span>
    </button>
  );
  const NetworkIcon = testnet ? FlaskConical : ShieldCheck;
  return (
    <section className="account-intro" aria-label={t("Before you start")}>
      <SandboxSwitch disabled={disabled} placement="welcome" />
      <div>
        <NetworkIcon aria-hidden="true" size={21} />
        <div>
          <h2>{testnet ? t("Testnet") : t("Private transfers")}</h2>
          <p>
            {testnet
              ? t("Use test tokens only. They have no real value.")
              : t(
                  "Transfers within SEAL are private. Deposits and withdrawals are public.",
                )}
          </p>
        </div>
      </div>
      <div>
        <KeyRound aria-hidden="true" size={21} />
        <div>
          <h2>{t("Recovery words")}</h2>
          <p>
            {t(
              "Keep your 24 words safe. Anyone with them can open your account.",
            )}
          </p>
        </div>
      </div>
      {options}
    </section>
  );
}

export function AccountOverview({
  balance,
  welcome,
  actions,
  quickActions,
  orders,
  margin,
  insights,
  growth,
  assets,
  activity,
}: {
  balance: ReactNode;
  welcome: ReactNode;
  actions?: ReactNode;
  /** The phone's action row, directly under the balance (QuickActions). */
  quickActions?: ReactNode;
  /** Open orders and positions, directly under the balance. */
  orders?: ReactNode;
  margin?: ReactNode;
  insights?: ReactNode;
  growth: ReactNode;
  /** Given the growth toggle to place in its heading; nothing hides the row. */
  assets: (growthToggle: ReactNode) => ReactNode;
  activity: ReactNode;
}) {
  // The projection opens in the side panel beside the page, on request.
  const [growthOpen, setGrowthOpen] = useState(false);
  const growthToggle = (
    <button
      type="button"
      className="swap-settings-toggle swap-market-toggle overview-growth-toggle"
      aria-label={t("Projected balance")}
      title={t("Projected balance")}
      aria-pressed={growthOpen}
      onClick={() => setGrowthOpen(!growthOpen)}
    >
      <TrendingUp size={18} aria-hidden="true" />
    </button>
  );
  const assetsPanel = assets(growthToggle);
  return (
    <>
      {(balance || welcome || actions) && (
        <div className="overview-top">
          {balance}
          {quickActions}
          {welcome}
          {actions}
        </div>
      )}
      {orders && <div className="overview-orders">{orders}</div>}
      {margin}
      {insights}
      {assetsPanel && (
        <div className="overview-middle overview-assets">{assetsPanel}</div>
      )}
      {growthOpen && (
        <Modal
          title={t("Projected balance")}
          close={() => setGrowthOpen(false)}
          compact
          stable={false}
          className="growth-dialog"
        >
          {growth}
        </Modal>
      )}
      {activity}
    </>
  );
}

export function PoolOverview({
  balance,
  rows,
  caption,
  note,
  stats,
  children,
}: {
  balance: ReactNode;
  rows: {
    symbol: TokenSymbol;
    value: string;
    rate: string;
    idleWeth?: string;
  }[];
  caption: string;
  note: string;
  stats?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="pool-overview">
        {balance}
        <section className="pool-art-card">
          <FlowingBackground variant="illustration" />
          <div>
            <span className="example-tag">{t("A shared private space")}</span>
            <h2>
              {t("Earn privately.")}
              <br />
              {t("Together.")}
            </h2>
            <p>{t("Transfers stay invested until withdrawn.")}</p>
          </div>
          <img src={illustrations.poolApp} alt="" width="420" height="420" />
        </section>
      </div>
      <section className="panel pool-assets">
        <div className="panel-heading">
          <h2>{t("Pool assets")}</h2>
          {stats ? (
            <a href="/stats" target="_blank" rel="noreferrer">
              {t("Pool stats")} <ArrowUpRight size={16} />
            </a>
          ) : (
            <span className="example-tag">{say(caption)}</span>
          )}
        </div>
        <div className="account-pool-table">
          {rows.map(({ symbol, value, rate, idleWeth }) => (
            <div key={symbol}>
              <TokenBadge symbol={symbol} />
              <div>
                <strong>{symbol}</strong>
                <span>{say(caption)}</span>
              </div>
              <strong>
                {say(value)}
                {idleWeth && (
                  <span className="pool-idle-weth">
                    {idleWeth} · {t("Idle")}
                  </span>
                )}
              </strong>
              <a
                href="https://app.aave.com/"
                target="_blank"
                rel="noopener noreferrer"
              >
                {say(rate)}
              </a>
            </div>
          ))}
        </div>
        <p className="fine-print">{say(note)}</p>
        {children}
      </section>
    </>
  );
}

export function AccountPreferences({
  sandbox,
  switchDisabled,
  theme,
  setTheme,
  celebration,
  setCelebration,
}: {
  sandbox: boolean;
  switchDisabled: boolean;
  theme: Appearance;
  setTheme: (value: Appearance) => void;
  celebration: number;
  setCelebration: (value: number) => void;
}) {
  const phone = usePhonePage();
  return (
    <section className="panel settings-panel" aria-label={t("Your experience")}>
      <div className="panel-heading">
        <h2>{t("Your experience")}</h2>
        <SettingsSections />
      </div>
      <div className="setting-row">
        <div>
          <strong>{t("Appearance")}</strong>
          <p>{t("Follow your device, or choose a theme.")}</p>
        </div>
        <AppearanceControl value={theme} onChange={setTheme} />
      </div>
      {(phone || iPhoneApp()) && <LanguageSetting />}
      <SandboxSwitch
        placement={sandbox ? "sandbox" : "account"}
        disabled={switchDisabled}
      />
      <PaymentSoundSetting />
      <AutoCollectSetting />
      <div className="setting-row">
        <div className="seal-preview-label">
          <SealMascot celebration={celebration} />
          <strong>{t("A happy seal")}</strong>
        </div>
        <button
          className="button secondary"
          onClick={() => setCelebration(Date.now())}
        >
          {t("Preview animation")}
        </button>
      </div>
      <IntentTimeoutSetting />
    </section>
  );
}

export function ActivityPanel({
  title,
  action,
  filters,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  filters?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel activity-panel account-activity-panel">
      <div className="panel-heading">
        <h2>{title}</h2>
        {action}
      </div>
      {filters}
      {children}
    </section>
  );
}

export function ViewActivity({ onClick }: { onClick: () => void }) {
  return (
    <button className="text-button" onClick={onClick}>
      {t("View all")} <ArrowRight size={16} />
    </button>
  );
}

export interface AccountActivityRow {
  id: string;
  title: string;
  detail: string;
  date?: number;
  amount?: string;
  asset?: string;
  incoming?: boolean;
  /** A private action: a lock instead of an arrow. */
  private?: boolean;
  /** The amount is not public: shown quietly, not as a figure. */
  concealed?: boolean;
  /** Empty when every row shares it (pool rows are all confirmed). */
  status: string;
  settled?: boolean;
  extra?: ReactNode;
  /** Only this account's own rows can reveal details. */
  onToggle?: () => void;
  expandedContent?: ReactNode;
  /** Its transaction on the explorer, beside the row (never inside its button), in a new tab. */
  link?: { href: string; label: string };
  /**
   * A swap: both tokens' logos as its icon, and what it sold and bought as its amount. A side
   * without `text` has no recorded amount ("—"); a bought side may be the order's minimum
   * ("min") or not read yet ("Awaiting fill").
   */
  swap?: {
    sold: { symbol?: string; text?: string };
    bought: {
      symbol?: string;
      text?: string;
      state: "received" | "minimum" | "awaiting" | "unknown";
    };
  };
}

/** A swap's amount: "3,000 DAI → 2,998.71 USDC"; on a phone, "−3,000 DAI" over "+2,998.71 USDC". */
function SwapAmounts({
  swap,
}: {
  swap: NonNullable<AccountActivityRow["swap"]>;
}) {
  const { sold, bought } = swap;
  const known = bought.text !== undefined;
  return (
    <span className="activity-amount activity-swap-amounts">
      <strong>
        <span
          className={`activity-swap-sold${sold.text === undefined ? " is-unknown" : ""}`}
        >
          {sold.text ?? "—"}
        </span>
        <span className="activity-swap-arrow">{" → "}</span>
        <span
          className={`activity-swap-bought is-${bought.state}${known ? "" : " is-unknown"}`}
        >
          {known
            ? bought.text
            : bought.state === "awaiting"
              ? t("Awaiting fill")
              : "—"}
          {known && bought.state === "minimum" && (
            <small className="activity-swap-min">
              {" "}
              {t("min", undefined, "minimum")}
            </small>
          )}
        </span>
      </strong>
    </span>
  );
}

/**
 * The activity's totals, which are also its filter: one tile per kind with its count, and "All".
 * Pressing a tile shows only that kind.
 */
export function ActivityTotals<Kind extends string>({
  label,
  tiles,
  selected,
  onSelect,
  caption,
}: {
  label: string;
  tiles: readonly { value: Kind | "all"; label: string; count?: number }[];
  selected: Kind | "all";
  onSelect: (value: Kind | "all") => void;
  /** What the counts cover, under the tiles. */
  caption?: ReactNode;
}) {
  return (
    <div className="activity-totals">
      <div
        className="activity-totals-tiles"
        role="group"
        aria-label={say(label)}
      >
        {tiles.map((tile) => (
          <button
            key={tile.value}
            aria-pressed={selected === tile.value}
            onClick={() => onSelect(tile.value)}
          >
            <strong>
              {tile.count === undefined ? "–" : tile.count.toLocaleString()}
            </strong>
            <span>{say(tile.label)}</span>
          </button>
        ))}
      </div>
      {caption && <p className="activity-totals-caption">{caption}</p>}
    </div>
  );
}

export function ActivityRows({
  rows,
  empty,
}: {
  rows: AccountActivityRow[];
  empty: ReactNode;
}) {
  const listId = useId();
  if (!rows.length) return empty;
  const statuses = rows.some((row) => row.status);
  // Rows that open keep a column for their chevron, and the rest an empty one, so all align.
  const openable = rows.some((row) => row.onToggle && !row.extra);
  // Likewise a column for explorer links, beside each row.
  const linked = rows.some((row) => row.link);
  // A swap's two amounts need a wider amount column, the same in every row.
  const swaps = rows.some((row) => row.swap);
  return (
    <div
      className={`activity-list account-activity-list${statuses ? "" : " without-status"}${openable ? " with-open" : ""}${linked ? " with-links" : ""}${swaps ? " with-swaps" : ""}`}
    >
      {rows.map((row) => {
        const opens = Boolean(row.onToggle && !row.extra);
        const expanded = Boolean(row.expandedContent);
        const detailId = `${listId}-${row.id}`;
        // Spans only: an opening row is one button.
        const cells = (
          <>
            {row.swap ? (
              // Both tokens' logos, with a swap mark where a transfer has its arrow.
              <span className="activity-icon is-swap" aria-hidden="true">
                <TokenPair
                  first={row.swap.sold.symbol}
                  second={row.swap.bought.symbol}
                />
                <span className="activity-swap-mark">
                  <ArrowLeftRight size={10} strokeWidth={2.6} />
                </span>
              </span>
            ) : rowToken(row.asset) ? (
              // The token's logo, with the action's arrow where a swap has its mark.
              <span className="activity-icon is-token" aria-hidden="true">
                <TokenBadge symbol={rowToken(row.asset)!} />
                <span
                  className={`activity-swap-mark activity-kind-mark${row.incoming ? " positive" : row.private ? " private" : ""}`}
                >
                  {row.incoming ? (
                    <ArrowDownLeft size={10} strokeWidth={2.6} />
                  ) : row.private ? (
                    <Lock size={9} strokeWidth={2.6} />
                  ) : (
                    <ArrowUpRight size={10} strokeWidth={2.6} />
                  )}
                </span>
              </span>
            ) : (
              <span
                className={`activity-icon${row.incoming ? " positive" : row.private ? " private" : ""}`}
                aria-hidden="true"
              >
                {row.incoming ? (
                  <ArrowDownLeft size={18} />
                ) : row.private ? (
                  <Lock size={16} />
                ) : (
                  <ArrowUpRight size={18} />
                )}
              </span>
            )}
            <span className="activity-description">
              <strong>{say(row.title)}</strong>
              <span>{say(row.detail)}</span>
              {row.extra}
            </span>
            {row.date !== undefined ? (
              <time
                className="activity-date"
                dateTime={new Date(row.date).toISOString()}
              >
                {new Date(row.date).toLocaleDateString(currentLocale(), {
                  month: "short",
                  day: "numeric",
                })}
              </time>
            ) : (
              <span className="activity-date" />
            )}
            {row.swap ? (
              <SwapAmounts swap={row.swap} />
            ) : (
              <span
                className={`activity-amount${row.incoming ? " positive-text" : ""}${row.concealed ? " is-concealed" : ""}`}
              >
                {row.amount && <strong>{say(row.amount)}</strong>}
                {/* The token again only where the amount doesn't already say it. */}
                {row.asset &&
                  !(row.amount ?? "").trim().endsWith(` ${row.asset}`) && (
                    <span>{say(row.asset)}</span>
                  )}
              </span>
            )}
            {statuses && (
              <span
                className={`account-activity-status${row.settled ? "" : " is-pending"}`}
              >
                {say(row.status)}
              </span>
            )}
            {openable && (
              <span className="activity-chevron" aria-hidden="true">
                {opens && <ChevronRight size={16} />}
              </span>
            )}
          </>
        );
        const line = opens ? (
          <button
            type="button"
            className="activity-row is-openable"
            key={row.id}
            aria-controls={detailId}
            aria-expanded={expanded}
            onClick={row.onToggle}
          >
            {cells}
          </button>
        ) : (
          <div className="activity-row" key={row.id}>
            {cells}
          </div>
        );
        if (!linked && !opens) return line;
        return (
          <div
            className={
              linked
                ? "activity-row-linked"
                : `activity-row-group${expanded ? " is-open" : ""}`
            }
            key={row.id}
          >
            {line}
            {linked &&
              (row.link ? (
                <a
                  className="activity-explorer-link"
                  href={row.link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={row.link.label}
                  title={row.link.label}
                >
                  <ExternalLink size={15} aria-hidden="true" />
                </a>
              ) : (
                <span className="activity-explorer-link" aria-hidden="true" />
              ))}
            {opens && (
              <div
                className="activity-row-details"
                id={detailId}
                hidden={!expanded}
                role="region"
                aria-label={say(row.title)}
              >
                {row.expandedContent}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
