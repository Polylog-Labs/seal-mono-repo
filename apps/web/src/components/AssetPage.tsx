import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  Eye,
  EyeOff,
  Send,
  Sprout,
  Wallet,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { t, say } from "../../../shared/i18n/core";
import { useMobileLayout } from "../../../shared/use-phone-layout";
import { ASSETS } from "../assets";
import { blendedAssetApy, dailyAssetEarnings } from "../asset-yield";
import { formatTokenAmount, formatTokenNumber } from "../token-amount";
import type { TokenSymbol } from "../types";
import { appShell } from "../platform/shell";
import { TokenBadge } from "./TokenBadge";
import { yieldActionTitle } from "./AssetYield";
import "./asset-page.css";

/** A detail belongs to one open account. No address, symbol or amount goes
 * into the URL or browser history. Return to the row that opened it. */
export function useAssetPage(scope: object | string | undefined) {
  const mobile = useMobileLayout();
  const [selection, setSelection] = useState<{
    scope: typeof scope;
    symbol: TokenSymbol;
    scroll: number;
  }>();
  const active =
    scope !== undefined && selection?.scope === scope ? selection : undefined;
  const previous = useRef<typeof selection>(undefined);

  useLayoutEffect(() => {
    if (selection && !active) setSelection(undefined);
    const last = previous.current;
    previous.current = active;
    if (active) {
      window.scrollTo({ top: 0, behavior: "instant" });
      document
        .querySelector<HTMLElement>(".asset-page h2")
        ?.focus({ preventScroll: true });
    } else if (last && scope === last.scope) {
      const row = document.querySelector<HTMLElement>(
        `.asset-table-name[data-asset="${last.symbol}"]`,
      );
      row?.focus({ preventScroll: true });
      window.scrollTo({ top: last.scroll, behavior: "instant" });
    }
  }, [active, selection, scope]);

  useLayoutEffect(() => {
    if (!active) return;
    const pop = () => setSelection(undefined);
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector(".dock-panel:not([hidden])")
      )
        back();
    };
    window.addEventListener("popstate", pop);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("popstate", pop);
      document.removeEventListener("keydown", escape);
    };
  }, [active]);

  function back() {
    setSelection(undefined);
    if (!appShell && history.state?.sealDetail) history.back();
  }
  return {
    symbol: active?.symbol,
    back,
    open(symbol: TokenSymbol) {
      if ((!mobile && !appShell) || !scope) return false;
      if (!appShell)
        history.pushState({ ...history.state, sealDetail: true }, "");
      setSelection({ scope, symbol, scroll: window.scrollY });
      return true;
    },
  };
}

type AssetAction = "deposit" | "swap" | "send" | "withdraw";

/** Overview in asset units. All values come from the same account snapshot
 * as the tapped row. A deposit opens the normal private deposit transaction. */
export function AssetPage({
  symbol,
  decimals,
  total,
  earning,
  pending = 0n,
  apy,
  rate,
  hidden,
  toggle,
  action,
  convert,
  busy,
  canSwap,
  network,
}: {
  symbol: TokenSymbol;
  decimals: number;
  total: bigint;
  earning: bigint;
  pending?: bigint;
  apy?: number;
  rate?: string;
  hidden: boolean;
  toggle: () => void;
  action: (kind: AssetAction) => void;
  convert?: (earn: boolean) => void;
  busy: boolean;
  canSwap: boolean;
  network: string;
}) {
  const idle = total - earning;
  const net = blendedAssetApy(total, earning, apy);
  const daily = dailyAssetEarnings(earning, decimals, apy);
  const units = (value: bigint) =>
    hidden ? "••••" : formatTokenAmount(value, decimals, symbol, "down");
  const amount = (value: bigint) =>
    hidden ? "••••" : `${units(value)} ${symbol}`;
  const actions = [
    ["deposit", t("Deposit"), ArrowDownToLine],
    ["swap", t("Swap"), ArrowLeftRight],
    ["send", t("Send"), Send],
    ["withdraw", t("Withdraw"), ArrowUpFromLine],
  ] as const;
  return (
    <section className="asset-page" aria-labelledby="asset-name">
      <div className="asset-page-summary">
        <div className="asset-page-identity">
          <TokenBadge symbol={symbol} />
          <div>
            <h2 id="asset-name" tabIndex={-1}>
              {ASSETS[symbol]?.name ?? symbol}
            </h2>
            <span>
              {symbol} · {say(network)}
            </span>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label={hidden ? t("Show balance") : t("Hide balance")}
            onClick={toggle}
          >
            {hidden ? <EyeOff size={21} /> : <Eye size={21} />}
          </button>
        </div>
        <div className="asset-page-balance">
          <span>{t("Private balance")}</span>
          <strong>
            {units(total)} <small>{symbol}</small>
          </strong>
          <div className="asset-page-rate">
            <Sprout size={17} aria-hidden="true" />
            {net === undefined
              ? t("Rate unavailable")
              : `${(net * 100).toFixed(2)}% ${t("Net APY")}`}
          </div>
          <div className="asset-page-daily">
            <span>{t("Estimated per day")}</span>
            <strong>
              {hidden
                ? "••••"
                : daily === undefined
                  ? "—"
                  : `${formatTokenNumber(daily, symbol, "nearest")} ${symbol}`}
            </strong>
          </div>
          {pending > 0n && (
            <small>{t("{amount} pending", { amount: amount(pending) })}</small>
          )}
        </div>
        <div
          className="asset-page-actions"
          role="group"
          aria-label={t("Actions")}
        >
          {actions.map(([kind, label, Icon]) => (
            <button
              key={kind}
              type="button"
              disabled={
                busy ||
                (kind !== "deposit" && total === 0n) ||
                (kind === "swap" && !canSwap)
              }
              onClick={() => action(kind)}
            >
              <span>
                <Icon size={23} aria-hidden="true" />
              </span>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="asset-page-positions">
        <div>
          <Wallet size={20} aria-hidden="true" />
          <div>
            <strong>{t("Idle balance")}</strong>
            <small>{t("0.00% APY")}</small>
          </div>
          <strong>{amount(idle)}</strong>
        </div>
        {rate && (
          <div>
            <Sprout size={20} aria-hidden="true" />
            <div>
              <strong>{t("Earning through Aave")}</strong>
              <small>{say(rate)}</small>
            </div>
            <strong>{amount(earning)}</strong>
          </div>
        )}
        {convert &&
          !hidden &&
          [true, false].map(
            (earn) =>
              (earn ? idle : earning) > 0n && (
                <button
                  key={String(earn)}
                  className="text-button"
                  type="button"
                  disabled={busy}
                  onClick={() => convert(earn)}
                >
                  {say(yieldActionTitle(earn))}
                </button>
              ),
          )}
      </div>
    </section>
  );
}
