import { popupType } from "../../../shared/apple-webkit";
import "./token-select.css";
import {
  useId,
  useLayoutEffect,
  useCallback,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { usePhoneLayout } from "../../../shared/use-phone-layout";
import { DesktopTokenMenu } from "../../../shared/token-picker/DesktopTokenMenu";
import { MobileTokenSheet } from "../../../shared/token-picker/MobileTokenSheet";
import type { TokenMenuProps } from "../../../shared/token-picker/types";
import { Check, ChevronDown, Search, Sprout } from "lucide-react";
import { ASSETS, type TokenSymbol } from "../assets";
import { issuerFreezeNote } from "../issuer-freeze";
import { TokenBadge } from "./TokenBadge";
import { assetSymbol, isEarning, parseAsset } from "../swap-asset";
import { say, t } from "../../../shared/i18n/core";

/** Options are token symbols, or asset keys that also offer yield-bearing versions. */
export function TokenSelect<T extends string = TokenSymbol>({
  label,
  value,
  options,
  onChange,
  disabled,
  balances,
  network,
  restFrom,
  searchOnly,
}: {
  label: string;
  value: T;
  options: readonly T[];
  onChange: (value: T) => void;
  disabled?: boolean;
  balances?: Partial<Record<T, string>>;
  network?: string;
  /**
   * Where the tokens not held start in `options` (token-picker.ts): they list under an
   * "All tokens" heading, after the ones held.
   */
  restFrom?: number;
  /** Offer this secondary asset only for an exact name or symbol search. */
  searchOnly?: T;
}) {
  const selected = parseAsset(value);
  const id = useId();
  const phone = usePhoneLayout();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState("");
  const open = Boolean(anchor && !disabled);
  const close = useCallback(
    (focus = true) => {
      setAnchor(null);
      setQuery("");
      if (focus) anchor?.focus({ preventScroll: true });
    },
    [anchor],
  );
  useLayoutEffect(() => {
    if (disabled && anchor) close(false);
  }, [disabled, anchor, close]);
  function navigate(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!phone && event.key === "Tab") {
      close(false);
      return;
    }
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      ),
    ];
    const typing = event.target instanceof HTMLInputElement;
    if (typing && event.key === "Enter") {
      event.preventDefault();
      items[0]?.click();
      return;
    }
    if (typing && !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    let index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") index++;
    else if (event.key === "ArrowUp")
      index = index < 0 ? items.length - 1 : index - 1;
    else if (event.key === "Home") index = 0;
    else if (event.key === "End") index = items.length - 1;
    else return;
    event.preventDefault();
    items[(index + items.length) % items.length]?.focus();
  }
  return (
    <>
      <button
        type="button"
        className="swap-token-select"
        aria-label={label}
        aria-haspopup={popupType(phone ? "dialog" : "listbox")}
        aria-expanded={open}
        aria-controls={open ? (phone ? `${id}-sheet` : id) : undefined}
        disabled={disabled}
        onClick={(event) => (open ? close() : setAnchor(event.currentTarget))}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setAnchor(event.currentTarget);
          }
        }}
      >
        <TokenBadge symbol={selected.symbol} earning={selected.earning} small />
        <strong>{selected.symbol}</strong>
        {selected.earning && (
          <span className="visually-hidden">
            {t(", earning yield on Aave")}
          </span>
        )}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && anchor && renderMenu(anchor)}
    </>
  );
  function renderMenu(trigger: HTMLButtonElement) {
    const term = query.trim().toLowerCase();
    const matches = (key: T) => {
      const symbol = assetSymbol(key);
      const name = ASSETS[symbol]?.name ?? "";
      if (key === searchOnly)
        return (
          !!term &&
          (term === symbol.toLowerCase() || term === name.toLowerCase())
        );
      return `${symbol} ${name} ${isEarning(key) ? "earning yield aave" : ""}`
        .toLowerCase()
        .includes(term);
    };
    /** The tokens held, then the rest under "All tokens", when the list has both. */
    const sections =
      restFrom !== undefined && restFrom > 0 && restFrom < options.length
        ? [
            options.slice(0, restFrom).filter(matches),
            options.slice(restFrom).filter(matches),
          ]
        : undefined;
    const filtered = sections ? sections.flat() : options.filter(matches);
    const menu: TokenMenuProps = {
      anchor: trigger,
      count: options.length,
      close,
      onKeyDown: navigate,
      heading: (
        <>
          <strong>{t("Select asset")}</strong>
          {network && <span className="network-badge">{say(network)}</span>}
        </>
      ),
      search: (
        <label className="token-search">
          <Search size={16} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("Search assets")}
            aria-label={t("Search assets")}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
          />
        </label>
      ),
      children: (
        <>
          <div
            id={id}
            role="listbox"
            aria-label={label}
            className="token-options"
          >
            {sections ? (
              <>
                {sections[0].length > 0 && (
                  <div role="group" aria-label={t("Your tokens")}>
                    {sections[0].map(option)}
                  </div>
                )}
                {sections[1].length > 0 && (
                  <div role="group" aria-labelledby={`${id}-rest`}>
                    <div id={`${id}-rest`} className="token-options-divider">
                      {t("All tokens")}
                    </div>
                    {sections[1].map(option)}
                  </div>
                )}
              </>
            ) : (
              filtered.map(option)
            )}
          </div>
          {!filtered.length && (
            <p className="token-empty" role="status">
              {t("No assets match “{query}”.", { query })}
            </p>
          )}
        </>
      ),
    };
    return createPortal(
      phone ? (
        <MobileTokenSheet {...menu} id={`${id}-sheet`} label={label} />
      ) : (
        <DesktopTokenMenu {...menu} />
      ),
      trigger.closest('[role="dialog"]') ?? document.body,
    );
  }

  function option(key: T) {
    const { symbol, earning } = parseAsset(key);
    const freeze = issuerFreezeNote(symbol);
    return (
      <button
        type="button"
        role="option"
        aria-selected={value === key}
        key={key}
        className={earning ? "token-option-earning" : undefined}
        title={freeze && say(freeze)}
        onClick={() => {
          onChange(key);
          close();
        }}
      >
        <TokenBadge symbol={symbol} earning={earning} small />
        <span className="token-option-name">
          <strong>
            {symbol}
            {earning && (
              <span className="token-earning-tag">
                <Sprout size={11} aria-hidden="true" /> {t("Earning")}
              </span>
            )}
          </strong>
          {ASSETS[symbol]?.name && (
            <small>
              {earning
                ? t("{name} · on Aave", { name: ASSETS[symbol].name })
                : ASSETS[symbol].name}
            </small>
          )}
        </span>
        {balances?.[key] !== undefined && (
          <span className="token-select-balance">
            <small>{t("Available")}</small>
            <strong>{balances[key]}</strong>
          </span>
        )}
        <span className="token-option-check">
          {value === key && <Check size={16} aria-hidden="true" />}
        </span>
      </button>
    );
  }
}
