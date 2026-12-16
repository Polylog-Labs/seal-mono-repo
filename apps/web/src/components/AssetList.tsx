import type { ReactNode } from "react";
import { appShell } from "../platform/shell";
import {
  useMobileLayout,
  usePhoneLayout,
} from "../../../shared/use-phone-layout";
import { FinancialValue } from "./FinancialValue";
import {
  ArrowUpFromLine,
  ArrowUpRight,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sprout,
} from "lucide-react";
import { TokenBadge, Tag } from "./TokenBadge";
import { ASSETS, formatAssetUnits } from "../assets";
import type { TokenSymbol } from "../types";
import { en, plural, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";

export function RefreshBalances({
  busy,
  refreshing,
  onRefresh,
}: {
  busy: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  // Pull to refresh is the visible phone control. Keep an equivalent action
  // for VoiceOver and hardware keyboards, without a second touch target.
  const phone = usePhoneLayout();
  return (
    <button
      type="button"
      className={
        phone ? "phone-refresh-action" : "icon-button position-refresh"
      }
      aria-label={t("Refresh balances")}
      disabled={busy || refreshing}
      aria-busy={refreshing}
      onClick={onRefresh}
    >
      {phone ? (
        t("Refresh balances")
      ) : (
        <RefreshCw
          size={18}
          className={refreshing ? "refresh-spinning" : undefined}
          aria-hidden="true"
        />
      )}
    </button>
  );
}

export interface AssetDisplay {
  symbol: TokenSymbol;
  balance: number;
  rate: string;
  /** Units held without yield. Shown with an "Earn yield" nudge. */
  idle?: number;
  /** Every unit is earning: the badge carries a sprout. */
  earning?: boolean;
  /**
   * Units an action in flight spends beyond its change: no longer in `balance`, shown beside it as
   * pending until it settles, or comes back if it doesn't.
   */
  pending?: number;
}

/** What an asset's pending amount means, on hover. */
const PENDING_TIP = en(
  "On its way out with an action that hasn’t settled yet, so it’s no longer in this balance. Its change is. If the action doesn’t settle, it comes back.",
);

/** An asset's pending amount, under its balance. */
function Pending({ asset, hidden }: { asset: AssetDisplay; hidden: boolean }) {
  if (!asset.pending) return null;
  return (
    <small className="asset-pending" title={say(PENDING_TIP)}>
      {t("{amount} pending", {
        amount: hidden ? "••••" : formatAssetUnits(asset.pending, asset.symbol),
      })}
    </small>
  );
}
export function AssetList({
  assets,
  hidden = false,
  onSelect,
  onAction,
  local = false,
  demo = false,
  holdingsOnly = false,
  compact = false,
  loading = false,
  unavailable = false,
  unavailableLabel = en(
    "Unlock or reconnect your account to view your assets.",
  ),
  rateSource = "Ethereum",
  heading,
  headerAction,
  onEarn,
  table = false,
}: {
  assets: AssetDisplay[];
  hidden?: boolean;
  onSelect: (symbol: TokenSymbol) => void;
  onAction?: (
    action: "deposit" | "withdraw" | "send",
    symbol: TokenSymbol,
  ) => void;
  local?: boolean;
  demo?: boolean;
  holdingsOnly?: boolean;
  compact?: boolean;
  loading?: boolean;
  unavailable?: boolean;
  /** Shown in place of the rows while they're unavailable. */
  unavailableLabel?: string;
  rateSource?: string;
  heading?: string;
  headerAction?: ReactNode;
  /** Supply an asset's idle funds to Aave so they earn. */
  onEarn?: (symbol: TokenSymbol) => void;
  /** One row per asset in columns, as on a lending dashboard. */
  table?: boolean;
}) {
  const wholeRow = useMobileLayout() || appShell;
  const visibleAssets = holdingsOnly
    ? assets.filter(({ balance, pending }) => balance > 0 || (pending ?? 0) > 0)
    : assets;
  return (
    <section
      className={`panel assets-panel ${compact ? "compact-assets" : ""}${table ? " assets-table-panel" : ""}`}
      aria-busy={loading}
    >
      <div className="panel-heading">
        <h2>
          {heading !== undefined
            ? say(heading)
            : holdingsOnly
              ? t("Your assets")
              : t("Assets")}
        </h2>
        <Tag>
          {loading || unavailable
            ? "—"
            : plural(visibleAssets.length, "# asset", "# assets")}
        </Tag>
        {headerAction}
      </div>
      <div
        className="asset-list-scroll"
        role={compact ? "region" : undefined}
        aria-label={compact ? t("Asset balances") : undefined}
        tabIndex={compact ? 0 : undefined}
      >
        {loading && (
          <div className="history-placeholder" role="status">
            <span className="visually-hidden">
              {t("Updating your deposited assets")}
            </span>
            <span className="balance-skeleton history-value-skeleton" />
            <span className="balance-skeleton history-value-skeleton" />
          </div>
        )}
        {unavailable && <p className="empty-assets">{say(unavailableLabel)}</p>}
        {holdingsOnly &&
          !loading &&
          !unavailable &&
          visibleAssets.length === 0 && (
            <p className="empty-assets">
              {t("Assets you deposit will appear here.")}
            </p>
          )}
        {table && !loading && !unavailable && visibleAssets.length > 0 && (
          <table className="asset-table">
            <thead>
              <tr>
                <th scope="col">{t("Asset")}</th>
                <th scope="col">{t("Balance")}</th>
                <th scope="col">{t("APY")}</th>
                <th scope="col">{t("Yield")}</th>
                <th scope="col">
                  <span className="visually-hidden">{t("Actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleAssets.map((asset) => (
                <tr
                  key={asset.symbol}
                  data-testid={`asset-${asset.symbol}`}
                  data-opens-asset={wholeRow || undefined}
                  // The name is the accessible button. Extend its tap area to
                  // the rest of the row, keeping Earn yield independent.
                  onClick={
                    wholeRow
                      ? (event) => {
                          if (
                            event.target instanceof Element &&
                            !event.target.closest("button, a")
                          )
                            onSelect(asset.symbol);
                        }
                      : undefined
                  }
                >
                  <td>
                    <button
                      type="button"
                      className="asset-table-name"
                      data-asset={asset.symbol}
                      onClick={() => onSelect(asset.symbol)}
                    >
                      <TokenBadge
                        symbol={asset.symbol}
                        earning={asset.earning}
                      />
                      <span>
                        <strong>{asset.symbol}</strong>
                        {ASSETS[asset.symbol]?.name && (
                          <small>{ASSETS[asset.symbol].name}</small>
                        )}
                      </span>
                    </button>
                  </td>
                  <td className="asset-table-number">
                    {hidden
                      ? "••••"
                      : formatAssetUnits(asset.balance, asset.symbol)}
                    <Pending asset={asset} hidden={hidden} />
                  </td>
                  <td className="asset-table-number">
                    <FinancialValue loading={asset.rate === "Loading…"}>
                      {say(asset.rate.replace(/ (net|example) APY$/, ""))}
                    </FinancialValue>
                  </td>
                  <td>
                    {!hidden && (asset.idle ?? 0) > 0 && onEarn ? (
                      <button
                        type="button"
                        className="earn-yield-nudge"
                        title={t("{amount} isn’t earning yet", {
                          amount: formatAssetUnits(asset.idle!, asset.symbol),
                        })}
                        onClick={() => onEarn(asset.symbol)}
                      >
                        <Sprout size={12} aria-hidden="true" />{" "}
                        <Rich
                          text="Earn yield<hidden> on {asset}</hidden>"
                          values={{ asset: asset.symbol }}
                          tags={{
                            hidden: (text) => (
                              <span className="visually-hidden">{text}</span>
                            ),
                          }}
                        />
                      </button>
                    ) : asset.earning ? (
                      <span className="asset-table-earning">
                        <Sprout size={12} aria-hidden="true" /> {t("Earning")}
                      </span>
                    ) : (
                      <span className="asset-table-muted">—</span>
                    )}
                  </td>
                  <td>
                    {onAction && (
                      <div className="asset-table-actions">
                        <button
                          type="button"
                          className="button secondary"
                          onClick={() => onAction("deposit", asset.symbol)}
                        >
                          <Rich
                            text="Deposit<hidden> {asset}</hidden>"
                            values={{ asset: asset.symbol }}
                            tags={{
                              hidden: (text) => (
                                <span className="visually-hidden">{text}</span>
                              ),
                            }}
                          />
                        </button>
                        <button
                          type="button"
                          className="button secondary"
                          disabled={!(asset.balance > 0)}
                          onClick={() => onAction("withdraw", asset.symbol)}
                        >
                          <Rich
                            text="Withdraw<hidden> {asset}</hidden>"
                            values={{ asset: asset.symbol }}
                            tags={{
                              hidden: (text) => (
                                <span className="visually-hidden">{text}</span>
                              ),
                            }}
                          />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t("Send {asset}", {
                            asset: asset.symbol,
                          })}
                          title={t("Send {asset}", { asset: asset.symbol })}
                          disabled={!(asset.balance > 0)}
                          onClick={() => onAction("send", asset.symbol)}
                        >
                          <Send size={15} />
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!table &&
          !loading &&
          !unavailable &&
          visibleAssets.map((asset) => (
            <div className="asset-row-shell" key={asset.symbol}>
              <button
                className="asset-row"
                data-testid={`asset-${asset.symbol}`}
                onClick={() => onSelect(asset.symbol)}
              >
                <TokenBadge symbol={asset.symbol} earning={asset.earning} />
                <div>
                  <strong>{asset.symbol}</strong>
                  {ASSETS[asset.symbol]?.name && (
                    <span>{ASSETS[asset.symbol].name}</span>
                  )}
                </div>
                <div className="asset-values">
                  <strong>
                    {hidden
                      ? "••••"
                      : formatAssetUnits(asset.balance, asset.symbol)}
                  </strong>
                  <Pending asset={asset} hidden={hidden} />
                  <span>
                    <FinancialValue loading={asset.rate === "Loading…"}>
                      {say(asset.rate)}
                    </FinancialValue>
                  </span>
                </div>
              </button>
              {onAction && (
                <div className="asset-row-actions">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("Deposit {asset}", { asset: asset.symbol })}
                    title={t("Deposit {asset}", { asset: asset.symbol })}
                    onClick={() => onAction("deposit", asset.symbol)}
                  >
                    <Plus size={15} />
                  </button>
                  {asset.balance > 0 && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("Withdraw {asset}", {
                        asset: asset.symbol,
                      })}
                      title={t("Withdraw {asset}", { asset: asset.symbol })}
                      onClick={() => onAction("withdraw", asset.symbol)}
                    >
                      <ArrowUpFromLine size={14} />
                    </button>
                  )}
                  {asset.balance > 0 && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t("Send {asset}", { asset: asset.symbol })}
                      title={t("Send {asset}", { asset: asset.symbol })}
                      onClick={() => onAction("send", asset.symbol)}
                    >
                      <Send size={14} />
                    </button>
                  )}
                </div>
              )}
              {onEarn && !hidden && (asset.idle ?? 0) > 0 && (
                <div className="earn-yield-row">
                  <Sprout size={13} aria-hidden="true" />
                  <span>
                    {t("{amount} isn’t earning yet", {
                      amount: formatAssetUnits(asset.idle!, asset.symbol),
                    })}
                  </span>
                  <button
                    type="button"
                    className="earn-yield-nudge"
                    onClick={() => onEarn(asset.symbol)}
                  >
                    <Rich
                      text="Earn yield<hidden> on {asset}</hidden>"
                      values={{ asset: asset.symbol }}
                      tags={{
                        hidden: (text) => (
                          <span className="visually-hidden">{text}</span>
                        ),
                      }}
                    />
                  </button>
                </div>
              )}
            </div>
          ))}
      </div>
      <div className="asset-footer">
        {demo && (
          <div className="asset-note">
            <ShieldCheck size={15} />
            <span>{t("Example balances and yields")}</span>
          </div>
        )}
        <a
          href="https://app.aave.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="asset-protocol"
        >
          <span className="aave-mark" aria-hidden="true">
            a
          </span>
          <span>
            {local
              ? t("Local test assets · yield-bearing and non-yield-bearing")
              : demo
                ? t("{source} reference supply rates when available", {
                    source: rateSource,
                  })
                : t("Earning balances are supplied to Aave V3")}
          </span>
          <ArrowUpRight size={12} aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}
