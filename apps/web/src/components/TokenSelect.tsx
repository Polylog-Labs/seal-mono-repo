import "./token-select.css";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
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
}) {
  const selected = parseAsset(value);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState({
    left: 0,
    top: 0,
    maxHeight: 360,
    width: 320,
  });
  const host =
    trigger.current?.closest('[role="dialog"]') ??
    (typeof document === "undefined" ? null : document.body);
  const matches = (key: T) =>
    `${assetSymbol(key)} ${ASSETS[assetSymbol(key)]?.name ?? ""} ${isEarning(key) ? "earning yield aave" : ""}`
      .toLowerCase()
      .includes(query.trim().toLowerCase());
  const filtered = options.filter(matches);
  /** The tokens held, then the rest under "All tokens", when the list has both. */
  const sections =
    restFrom !== undefined && restFrom > 0 && restFrom < options.length
      ? [
          options.slice(0, restFrom).filter(matches),
          options.slice(restFrom).filter(matches),
        ]
      : undefined;
  function close(focus = true) {
    setOpen(false);
    setQuery("");
    if (focus) trigger.current?.focus();
  }
  // Place the portal before its first paint, including when reopening after a
  // scroll or resize. A passive effect exposes the initial/stale coordinates.
  useLayoutEffect(() => {
    if (!open || disabled) {
      setOpen(false);
      return;
    }
    const place = () => {
      const rect = trigger.current!.getBoundingClientRect();
      const width = Math.min(340, innerWidth - 24);
      const available = innerHeight - rect.bottom - 16;
      const height = Math.min(408, options.length * 64 + 110);
      const above = available < Math.min(height, 240) && rect.top > available;
      setPosition({
        left: Math.max(
          12,
          Math.min(rect.right - width, innerWidth - width - 12),
        ),
        top: above ? Math.max(12, rect.top - height - 8) : rect.bottom + 8,
        maxHeight: Math.max(
          100,
          above ? Math.min(height, rect.top - 20) : Math.min(height, available),
        ),
        width,
      });
    };
    place();
    search.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (
        !trigger.current?.contains(event.target as Node) &&
        !menu.current?.contains(event.target as Node)
      )
        close(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, disabled, options.length]);
  function navigate(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    const items = [
      ...(menu.current?.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      ) ?? []),
    ];
    const typing = event.target === search.current;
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
        ref={trigger}
        type="button"
        className="swap-token-select"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        onClick={() => {
          setQuery("");
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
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
      {open &&
        host &&
        createPortal(
          <div
            ref={menu}
            className="token-select-menu searchable-token-menu"
            style={position}
            onKeyDown={navigate}
          >
            <div className="token-menu-heading">
              <strong>{t("Select asset")}</strong>
              {network && <span className="network-badge">{say(network)}</span>}
            </div>
            <label className="token-search">
              <Search size={16} aria-hidden="true" />
              <input
                ref={search}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("Search assets")}
                aria-label={t("Search assets")}
                autoComplete="off"
              />
            </label>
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
          </div>,
          host,
        )}
    </>
  );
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
