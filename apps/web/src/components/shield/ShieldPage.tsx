import {
  useCallback,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  ShieldCheck,
  ExternalLink,
  Lock,
  Sprout,
} from "lucide-react";
import { ActionCard } from "../../../../shared/ActionCard";
import { illustrations } from "../../../../shared/illustrations";
import type { TokenSymbol } from "../../types";
import { formatAssetUnits } from "../../assets";
import type { UsdPrices } from "../../prices";
import { formatTokenNumber } from "../../token-amount";
import { tokenPickerList } from "../../token-picker";
import { transactionLink } from "../../transaction-explorer";
import type { Arrival } from "../../note-arrivals";
import { normalizeAmountInput } from "../../math";
import { TokenSelect } from "../TokenSelect";
import { WithdrawDestination, type Destination } from "../WithdrawDestination";
import {
  amountWarnings,
  GOOD_DEPOSITS,
  GOOD_HOURS,
  SOON_DEPOSITS,
  SOON_HOURS,
  stillNeeded,
  withdrawGuidance,
  type PoolEvent,
  type WithdrawAnchor,
} from "../../shield-guidance";
import { InfoTooltip } from "../InfoTooltip";
import { inputNumber, maxInputNumber } from "../trade/order-book";
import { formatUnits } from "ethers";
import {
  freeFunds,
  fundsName,
  fundsShortfall,
  shortfallCopy,
  spendFrom,
  typedUnits,
  type FundsRemedy,
  type PositionFunds,
} from "../../position-funds";
import { FundsFrom, FundsShortfallNote } from "../FundsFrom";
import { useCardHighlight } from "../../use-card-highlight";
import type { WalletBalanceStatus } from "../../use-wallet-balances";
import type { WalletNetworkSwitch } from "../../use-wallet-network-switch";
import { usePageDock } from "../../dock";
import { en, plural, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";
import "./shield.css";

type ShieldAction = "deposit" | "withdraw";
/** Where a deposit comes from: the connected wallet, or a transfer to the account's deposit address. */
type DepositSource = "wallet" | "address";

/** From another page, wait for the Shield card to mount before drawing attention to it. */
export function useShieldDepositFocus() {
  const current = useRef<(() => void) | null>(null);
  const requested = useRef(false);
  const focusDeposit = useCallback((focus: (() => void) | null) => {
    current.current = focus;
    if (focus && requested.current) {
      requested.current = false;
      focus();
    }
  }, []);
  function showDeposit(openShield: () => void) {
    if (current.current) {
      current.current();
    } else {
      requested.current = true;
      openShield();
    }
  }
  return { focusDeposit, showDeposit };
}

/** How private a withdrawal now would be. Advice only: it never holds a withdrawal back. */
const TIMING = {
  wait: { label: en("More privacy if you wait"), tone: "wait" },
  soon: { label: en("Getting more private"), tone: "soon" },
  good: { label: en("Strong privacy"), tone: "good" },
  // Before any pool activity is read there is nothing to judge by.
  loading: { label: en("Checking activity"), tone: "soon" },
} as const;

/** What a privacy badge measures, and what it doesn't promise. */
function PrivacyInfo({
  symbol,
  from,
}: {
  symbol: TokenSymbol;
  from: WithdrawAnchor;
}) {
  const counted =
    from === "pool"
      ? t(
          "The {asset} deposits and private actions in the pool’s last 24 hours.",
          {
            asset: symbol,
          },
        )
      : from === "deposit"
        ? t(
            "The {asset} deposits and private actions since your {asset} deposit.",
            {
              asset: symbol,
            },
          )
        : t(
            "The {asset} deposits and private actions since your {asset} last arrived.",
            { asset: symbol },
          );
  return (
    <InfoTooltip label={t("What withdrawal privacy means")}>
      <strong>{t("What this measures")}</strong>
      <span>
        {counted}{" "}
        {t(
          "A withdrawal could have come from any of them, so the more there are, and the longer you wait, the harder it is to link to you.",
        )}
      </span>
      <span>
        {t(
          "Strong privacy: {goodNotes}+ notes and {goodHours}+ hours. Getting more private: {soonNotes}+ notes and {soonHours}+ hour.",
          {
            goodNotes: GOOD_DEPOSITS,
            goodHours: GOOD_HOURS,
            soonNotes: SOON_DEPOSITS,
            soonHours: SOON_HOURS,
          },
        )}
      </span>
      <small>
        {t(
          "An estimate, not a guarantee. A withdrawal can still be linked by its amount, such as the exact amount you deposited, or by the wallet it goes to.",
        )}
      </small>
    </InfoTooltip>
  );
}

const span = (hours: number) =>
  hours >= 48
    ? plural(Math.floor(hours / 24), "# day", "# days")
    : t("{hours} h", { hours: Math.floor(hours) });

function ago(time: number, now: number) {
  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  if (minutes < 60) return t("{minutes} min ago", { minutes: minutes || 1 });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("{hours} h ago", { hours });
  return plural(Math.round(hours / 24), "# day ago", "# days ago");
}

/**
 * The simplest private flow: deposit into the shared pool, wait while others
 * deposit too, then withdraw to any wallet. Deposits and withdrawals open the
 * usual review and proof panel.
 */
export function ShieldPage({
  initialAction = "deposit",
  focusDeposit,
  tokens,
  shielded,
  hideBalance = false,
  wallet,
  walletStatus,
  useLocalWallet,
  connectWallet,
  networkSwitch,
  walletEth = false,
  walletLimit,
  depositEarnsYield,
  prices,
  events,
  eventsStatus = "ready",
  arrivals,
  now,
  destinations,
  recentDestinations,
  rememberDestination,
  funds,
  disabled = false,
  demo = false,
  chainId,
  onDeposit,
  onWithdraw,
  onCancelOrder,
  onActivity,
  onSendNow,
  depositAddress,
}: {
  /** The action it opens on: the phone's Withdraw tile opens withdrawal. */
  initialAction?: ShieldAction;
  focusDeposit?: Ref<() => void>;
  tokens: readonly TokenSymbol[];
  /** Your private balance per asset, in units. */
  shielded: Partial<Record<TokenSymbol, number>>;
  /** Masks private balances while the account's eye toggle is closed. */
  hideBalance?: boolean;
  /** Your wallet balance per asset, when known. */
  wallet?: Partial<Record<TokenSymbol, number>>;
  walletStatus?: WalletBalanceStatus;
  useLocalWallet?: () => void;
  connectWallet?: () => void;
  networkSwitch?: WalletNetworkSwitch;
  /** A WETH deposit pays with the wallet's ETH, so `wallet.WETH` is its ETH. */
  walletEth?: boolean;
  /** The most the wallet can deposit, where another way to pay covers more than `wallet`. */
  walletLimit?: Partial<Record<TokenSymbol, number>>;
  depositEarnsYield?: (symbol: TokenSymbol) => boolean;
  /** They order the deposit's assets by what the wallet holds of each. */
  prices?: UsdPrices;
  events: readonly PoolEvent[];
  /** Live activity waits for the account's own sync, which reads it. */
  eventsStatus?: "waiting" | "ready";
  /** Per asset, the latest transaction that brought it into the account (`note-arrivals.ts`). */
  arrivals?: Partial<Record<TokenSymbol, string | Arrival>>;
  now: number;
  destinations: readonly Destination[];
  /** Wallets the account withdrew to lately, newest first: `withdraw-destinations.ts`. */
  recentDestinations?: readonly string[];
  /** Keeps a chosen withdrawal wallet with the account. */
  rememberDestination?: (address: string) => void;
  /**
   * Per asset, its positions (Idle, Aave) with their decimals. A withdrawal pays from one: with
   * them the card names it, starts from the one with the most free, and says why an amount
   * doesn't fit before any proof.
   */
  funds?: Partial<
    Record<
      TokenSymbol,
      { decimals: number; positions: readonly PositionFunds[] }
    >
  >;
  disabled?: boolean;
  demo?: boolean;
  /** The deployment's network: pool activity links its transactions on its explorer. */
  chainId?: number;
  onDeposit: (symbol: TokenSymbol, amount: string) => void;
  /** Max spends all free shares of the chosen position, even when its token price changes. */
  onWithdraw: (
    symbol: TokenSymbol,
    amount: string,
    to: string,
    position?: string,
    all?: boolean,
  ) => void;
  /** Opens an open order's cancellation. */
  onCancelOrder?: (id: string) => void;
  /** Opens Activity, where a payment waiting for its batch can be sent now. */
  onActivity?: () => void;
  /** Sends a payment waiting for its batch now (its in-flight record's id), from its review. */
  onSendNow?: (id: string) => void;
  /**
   * The asset's deposit address (`DepositFromExchange`),
   * or why this deployment can't give one. Offered beside the wallet deposit when given.
   */
  depositAddress?: (symbol: TokenSymbol) => ReactNode;
}) {
  const highlight = useCardHighlight<HTMLDivElement>(true);
  // Reviews and proofs open beside the card, in place of the guidance.
  const setDock = usePageDock();
  const [action, setAction] = useState<ShieldAction>(initialAction);
  const [source, setSource] = useState<DepositSource>("wallet");
  const pulse = useRef<Animation>(null);
  useImperativeHandle(
    focusDeposit,
    () => () => {
      setAction("deposit");
      setAmount((previous) => (typeof previous === "string" ? previous : ""));
      const card = highlight.current;
      if (!card) return;
      const reducedMotion = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      card.scrollIntoView({
        block: "start",
        behavior: reducedMotion ? "instant" : "smooth",
      });
      pulse.current?.cancel();
      const glow = "0 0 0 3px var(--button-top), 0 0 22px var(--button-top)";
      pulse.current = card.animate(
        { boxShadow: reducedMotion ? [glow, glow] : ["none", glow, "none"] },
        { duration: reducedMotion ? 550 : 850, easing: "ease-in-out" },
      );
    },
    [highlight],
  );
  const toAddress =
    action === "deposit" && depositAddress && source === "address";
  const [symbol, setSymbol] = useState<TokenSymbol>(
    tokens.includes("USDC") ? "USDC" : tokens[0],
  );
  // An edit replaces Max, even if the amount typed happens to match the balance.
  const [entry, setAmount] = useState<string | { max: string }>("");
  // No default destination: the connected wallet is the one most likely to have deposited,
  // and a withdrawal to it is public. The person picks one.
  const [to, setTo] = useState("");
  // A withdrawal pays from one of the asset's positions: the one picked, or the one with the most free.
  const [picked, setPicked] = useState<Partial<Record<TokenSymbol, string>>>(
    {},
  );
  const token = action === "withdraw" ? funds?.[symbol] : undefined;
  const from = token && spendFrom(token.positions, picked[symbol]);
  const all = typeof entry !== "string" && entry.max === from?.id;
  const amount =
    typeof entry === "string"
      ? entry
      : all && from && token
        ? formatUnits(freeFunds(from), token.decimals).replace(/\.0$/, "")
        : "";
  const inTokens = (units: bigint) =>
    Number(formatUnits(units, token?.decimals ?? 18));
  /** Short labels round down. The input keeps every token decimal. */
  const shown = (units: bigint) =>
    formatAssetUnits(Number(maxInputNumber(inTokens(units), 8)) || 0, symbol);
  const balance = shielded[symbol] ?? 0;
  const guidance = withdrawGuidance({
    events,
    symbol,
    // A suggested amount one withdrawal can pay.
    balance: from ? inTokens(freeFunds(from)) : balance,
    now,
    arrival: arrivals?.[symbol],
  });
  const loading = eventsStatus === "waiting";
  const timing = TIMING[loading ? "loading" : guidance.timing];
  const hours = guidance.hours ?? 0;
  // The bars show exactly what the badge is judged on.
  const meters =
    guidance.from === "pool"
      ? [
          {
            label: t("New notes in the last 24 h"),
            value: guidance.notes,
            shown: String(guidance.notes),
            goal: GOOD_DEPOSITS,
            goalText: String(GOOD_DEPOSITS),
          },
        ]
      : [
          {
            label:
              guidance.from === "deposit"
                ? t("New notes since your {asset} deposit", { asset: symbol })
                : t("New notes since your last {asset} arrived", {
                    asset: symbol,
                  }),
            value: guidance.notes,
            shown: String(guidance.notes),
            goal: GOOD_DEPOSITS,
            goalText: String(GOOD_DEPOSITS),
          },
          {
            label:
              guidance.from === "deposit"
                ? t("Time since your deposit")
                : t("Time since it arrived"),
            value: hours,
            shown: span(hours),
            goal: GOOD_HOURS,
            goalText: t("{hours} h", { hours: GOOD_HOURS }),
          },
        ];
  const advice = loading
    ? t("This fills in once the pool’s activity has loaded.")
    : guidance.from === "pool"
      ? balance > 0
        ? t(
            "No record of when your {asset} arrived, so this goes by the pool’s last 24 hours.",
            { asset: symbol },
          )
        : t("No {asset} here yet, so this goes by the pool’s last 24 hours.", {
            asset: symbol,
          })
      : guidance.timing === "good"
        ? guidance.from === "deposit"
          ? t(
              "If you want to withdraw, privacy is strong now: the wallet you withdraw to is hard to link to the one you deposited from.",
            )
          : t(
              "If you want to withdraw, privacy is strong now: the withdrawal is hard to link to when your {asset} arrived.",
              { asset: symbol },
            )
        : t("For a more private withdrawal, wait for about {needed}.", {
            needed: say(stillNeeded(guidance)),
          });
  const value = Number(amount);
  const warnings =
    action === "withdraw" ? amountWarnings(value, { events, symbol }) : [];
  const shortfall =
    token && from
      ? fundsShortfall(
          token.positions,
          from.id,
          typedUnits(amount, token.decimals),
        )
      : undefined;
  const shortfallNote =
    shortfall &&
    shortfallCopy(shortfall, {
      symbol,
      verb: "Withdraw",
      amount: shown,
      named: shown,
      now,
      cancel: Boolean(onCancelOrder),
      sendNow: Boolean(onSendNow),
      activity: Boolean(onActivity),
    });
  const remedy = (way: FundsRemedy) => {
    if (way.kind === "cancel") return onCancelOrder?.(way.order);
    if (way.kind === "activity") return onActivity?.();
    if (way.kind === "sendNow") return onSendNow?.(way.id);
    setPicked((current) => ({ ...current, [symbol]: way.position }));
    if (way.amount !== undefined) setAmount({ max: way.position });
  };
  const available =
    action === "deposit"
      ? wallet?.[symbol]
      : from
        ? inTokens(freeFunds(from))
        : shielded[symbol];
  const limit =
    action === "deposit" ? (walletLimit?.[symbol] ?? available) : available;
  const tooMuch = from
    ? Boolean(shortfall)
    : limit !== undefined && value > limit;
  const paysEth =
    action === "deposit" &&
    (symbol === "ETH" || (walletEth && symbol === "WETH"));
  const formatBalance = (asset: TokenSymbol, amount: number | undefined) =>
    amount === undefined
      ? "—"
      : action === "withdraw" && hideBalance
        ? "••••"
        : action === "deposit" && walletEth && asset === "WETH"
          ? `${formatTokenNumber(amount, "ETH", "down")} ETH`
          : // Stablecoins as money, "$25.00"; any other token in its units.
            formatAssetUnits(amount, asset);
  const pickerBalances = Object.fromEntries(
    tokens.map((asset) => {
      const positions = funds?.[asset];
      const balance =
        action === "deposit"
          ? wallet?.[asset]
          : positions
            ? Number(
                formatUnits(
                  positions.positions.reduce(
                    (total, position) => total + freeFunds(position),
                    0n,
                  ),
                  positions.decimals,
                ),
              )
            : shielded[asset];
      return [asset, formatBalance(asset, balance)];
    }),
  );
  const selectedBalance = formatBalance(symbol, available);
  const fundingStatus =
    action === "deposit" && !toAddress && walletStatus
      ? walletStatus === "ready" && available === undefined
        ? "unavailable"
        : walletStatus
      : "ready";
  const fundingMessage = {
    disconnected: t("Connect a funding wallet to deposit."),
    loading: t("Checking your wallet balance…"),
    "wrong-network": t("Your funding wallet is on a different network."),
    "wrong-fork": t("Your funding wallet is using a different local fork."),
    unavailable: t("The wallet balance is temporarily unavailable."),
    ready: undefined,
  }[fundingStatus];
  const walletAction =
    fundingStatus === "disconnected" ? connectWallet : networkSwitch?.run;
  const walletActionLabel =
    fundingStatus === "disconnected"
      ? t("Connect wallet")
      : networkSwitch?.label;
  const fundingAction =
    fundingStatus === "ready" || fundingStatus === "loading"
      ? undefined
      : (walletAction ?? useLocalWallet);
  /** The deposit's assets: the ones in the wallet by value, then the rest (token-picker.ts). */
  const deposits =
    action === "deposit" && wallet
      ? tokenPickerList(tokens, {
          held: (token) => wallet[token] ?? 0,
          usd: (token) => prices?.[token]?.usd,
          symbol: (token) => (walletEth && token === "WETH" ? "ETH" : token),
          all: true,
        })
      : undefined;
  const ready =
    value > 0 &&
    !tooMuch &&
    !disabled &&
    fundingStatus === "ready" &&
    (action === "deposit" || Boolean(to));
  // Rows past what fits are clipped by layout; this only bounds the work.
  const visible = events.slice(0, 24);
  const day = events.filter((event) => now - event.time <= 86_400_000);
  const count = (kind: PoolEvent["kind"]) =>
    day.filter((event) => event.kind === kind).length;
  const useAmount = (next: number) => {
    setAction("withdraw");
    setAmount(inputNumber(next, 8));
  };
  const activity = (
    <div className="shield-activity">
      <header className="shield-activity-head">
        <h3>{t("Pool activity")}</h3>
        <div className="shield-window" title={t("Last 24 hours")}>
          <dl className="shield-stats" aria-label={t("Last 24 hours")}>
            {(
              [
                ["deposit", t("deposits")],
                ["action", t("private", undefined, "activity")],
                ["withdraw", t("withdrawals")],
              ] as const
            ).map(([kind, label]) => (
              <div key={kind}>
                <dt>{label}</dt>
                <dd>
                  {loading ? (
                    <span className="balance-skeleton shield-skeleton-stat" />
                  ) : (
                    count(kind)
                  )}
                </dd>
              </div>
            ))}
          </dl>
          <span aria-hidden="true">{t("24 h")}</span>
        </div>
      </header>
      {loading ? (
        <>
          <p className="visually-hidden" role="status">
            {t("Pool activity appears once your account has synced.")}
          </p>
          {/* Placeholder rows in the list's shape while the pool's events load. */}
          <ul className="shield-events" aria-hidden="true">
            {[0, 1, 2, 3].map((row) => (
              <li key={row}>
                <span className="balance-skeleton shield-event-icon" />
                <span className="shield-event-main">
                  <span className="balance-skeleton shield-skeleton-title" />
                  <span className="balance-skeleton shield-skeleton-time" />
                </span>
                <span className="balance-skeleton shield-skeleton-amount" />
              </li>
            ))}
          </ul>
        </>
      ) : visible.length ? (
        <ul className="shield-events">
          {visible.map((event) => {
            const title = {
              deposit: en("Deposit", "noun"),
              withdraw: en("Withdrawal"),
              action: en("Private action"),
            }[event.kind];
            const link = transactionLink(chainId, event.transaction, title);
            return (
              <li key={event.id}>
                <span className={`shield-event-icon is-${event.kind}`}>
                  {event.kind === "deposit" ? (
                    <ArrowDownLeft size={15} aria-hidden="true" />
                  ) : event.kind === "withdraw" ? (
                    <ArrowUpRight size={15} aria-hidden="true" />
                  ) : (
                    <Lock size={14} aria-hidden="true" />
                  )}
                </span>
                <span className="shield-event-main">
                  <strong>
                    {event.kind === "deposit"
                      ? t("Deposit", undefined, "noun")
                      : say(title)}
                    {event.mine && (
                      <span className="shield-you">{t("You")}</span>
                    )}
                  </strong>
                  <small>{ago(event.time, now)}</small>
                </span>
                <span className="shield-event-amount">
                  {event.kind === "action" ||
                  event.amount === undefined ||
                  !event.symbol ? (
                    <em>{t("Hidden")}</em>
                  ) : (
                    <>
                      {formatAssetUnits(event.amount, event.symbol)}
                      {!formatAssetUnits(event.amount, event.symbol).includes(
                        event.symbol,
                      ) && <small>{event.symbol}</small>}
                    </>
                  )}
                </span>
                {link && (
                  <a
                    className="shield-event-link"
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={say(link.label)}
                    title={say(link.label)}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="shield-empty">{t("No recent activity.")}</p>
      )}
    </div>
  );
  return (
    <div className="shield-page">
      <section className="shield-main">
        <div className="shield-column">
          <div className="shield-account" ref={highlight}>
            <ActionCard
              actions={["deposit", "withdraw"]}
              value={action}
              onChange={(next) => {
                if (action !== next && all) setAmount("");
                setAction(next as ShieldAction);
              }}
              className="shield-card"
              animateHeight
            >
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!ready || toAddress) return;
                  if (action === "deposit") onDeposit(symbol, amount);
                  else onWithdraw(symbol, amount, to, from?.id, all);
                }}
              >
                <div className="shield-card-heading">
                  <div>
                    <h3>
                      {action === "deposit" ? t("Deposit") : t("Withdraw")}
                    </h3>
                    <p>
                      {toAddress
                        ? t("Send to your own deposit address.")
                        : action === "deposit"
                          ? t("Shield funds from your wallet.")
                          : t("Send shielded funds to any wallet.")}
                    </p>
                  </div>
                  <img
                    src={illustrations.savings}
                    width="60"
                    height="60"
                    alt=""
                  />
                </div>
                {action === "deposit" && depositAddress && (
                  <div
                    className="shield-source"
                    role="group"
                    aria-label={t("Deposit from")}
                  >
                    {(
                      [
                        ["wallet", t("From a wallet")],
                        ["address", t("Send to an address")],
                      ] as const
                    ).map(([value, text]) => (
                      <button
                        type="button"
                        key={value}
                        aria-pressed={source === value}
                        onClick={() => setSource(value)}
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                )}
                {toAddress ? (
                  <div className="shield-exchange">
                    <div className="shield-route shield-exchange-asset">
                      <span>{t("Asset")}</span>
                      <TokenSelect
                        label={t("Shield asset")}
                        value={symbol}
                        options={deposits?.options ?? tokens}
                        onChange={(next) => {
                          setSymbol(next);
                          setAmount("");
                        }}
                        disabled={disabled}
                      />
                    </div>
                    {depositAddress(symbol)}
                  </div>
                ) : (
                  <>
                    <div className="shield-amount">
                      <div className="shield-amount-label">
                        <label htmlFor="shield-amount">{t("Amount")}</label>
                        {action === "withdraw" && (
                          <span>
                            {all
                              ? t("Full balance before fees")
                              : t("Wallet receives")}
                          </span>
                        )}
                      </div>
                      <div className="shield-amount-row">
                        <input
                          id="shield-amount"
                          inputMode="decimal"
                          autoComplete="off"
                          placeholder="0"
                          value={amount}
                          disabled={disabled}
                          onChange={(event) =>
                            setAmount(normalizeAmountInput(event.target.value))
                          }
                        />
                        <TokenSelect
                          label={t("Shield asset")}
                          value={symbol}
                          options={deposits?.options ?? tokens}
                          balances={
                            action === "deposit" && deposits
                              ? deposits.balances
                              : pickerBalances
                          }
                          restFrom={deposits?.restFrom}
                          onChange={(next) => {
                            setSymbol(next);
                            setAmount("");
                          }}
                          disabled={disabled}
                        />
                      </div>
                      <div className="shield-balance-actions">
                        <small className="shield-balance">
                          {action === "deposit"
                            ? t("Wallet: {amount}", { amount: selectedBalance })
                            : token && from && token.positions.length > 1
                              ? t("Shielded: {amount} · {source}", {
                                  amount: selectedBalance,
                                  source: say(fundsName(from.mode)),
                                })
                              : t("Shielded: {amount}", {
                                  amount: selectedBalance,
                                })}
                          {from && from.held > 0n && !hideBalance && (
                            <>
                              {" "}
                              {t("· {amount} in orders", {
                                amount: shown(from.held),
                              })}
                            </>
                          )}
                        </small>
                        {/* Leave ETH in the wallet for gas. */}
                        {!paysEth && available !== undefined && (
                          <button
                            type="button"
                            className="swap-half shield-max-chip"
                            disabled={disabled || !(available > 0)}
                            onClick={() =>
                              setAmount(
                                from
                                  ? { max: from.id }
                                  : maxInputNumber(available, 8),
                              )
                            }
                          >
                            {t("MAX")}
                          </button>
                        )}
                      </div>
                    </div>
                    {action === "deposit" ? (
                      <div className="shield-route">
                        <span>{t("Into")}</span>
                        <strong>
                          {(depositEarnsYield?.(symbol) ?? demo) ? (
                            <Rich
                              text="Your shielded balance<earning>earning</earning>"
                              tags={{
                                earning: (text) => (
                                  <>
                                    <Sprout size={13} aria-hidden="true" />{" "}
                                    {text}
                                  </>
                                ),
                              }}
                            />
                          ) : (
                            t("Private account · Idle")
                          )}
                        </strong>
                      </div>
                    ) : (
                      <>
                        {token &&
                          from &&
                          token.positions.some(
                            (p) => p.id !== from.id && p.total > 0n,
                          ) && (
                            <div className="shield-route shield-from">
                              <span>{t("From")}</span>
                              <FundsFrom
                                label={t("Withdraw from")}
                                positions={token.positions}
                                chosen={from.id}
                                amount={shown}
                                onChoose={(p) => {
                                  if (all && p.id !== from.id) setAmount("");
                                  setPicked((current) => ({
                                    ...current,
                                    [symbol]: p.id,
                                  }));
                                }}
                                disabled={disabled}
                              />
                            </div>
                          )}
                        {shortfallNote && (
                          <FundsShortfallNote
                            lines={shortfallNote.lines}
                            remedies={shortfallNote.remedies}
                            onRemedy={remedy}
                            disabled={disabled}
                          />
                        )}
                        <WithdrawDestination
                          value={to}
                          onChange={setTo}
                          options={destinations}
                          recent={recentDestinations}
                          remember={rememberDestination}
                          disabled={disabled}
                        />
                        <div
                          className={`shield-timing-inline is-${timing.tone}`}
                        >
                          <ShieldCheck size={14} aria-hidden="true" />
                          <span>
                            {say(timing.label)}
                            {!loading && (
                              <PrivacyInfo
                                symbol={symbol}
                                from={guidance.from}
                              />
                            )}
                          </span>
                          {guidance.suggested !== undefined && (
                            <button
                              type="button"
                              className="text-button"
                              title={t(
                                "A common {asset} amount, harder to pick out",
                                { asset: symbol },
                              )}
                              onClick={() => useAmount(guidance.suggested!)}
                            >
                              {t("Use {amount}", {
                                amount: formatAssetUnits(
                                  guidance.suggested,
                                  symbol,
                                ),
                              })}
                            </button>
                          )}
                          {timing.tone !== "good" && (
                            <small>
                              {t(
                                "You can withdraw at any time. Waiting is only for your privacy.",
                              )}
                            </small>
                          )}
                        </div>
                      </>
                    )}
                    {((tooMuch && !shortfallNote?.lines.length) ||
                      warnings.length > 0) && (
                      <ul className="shield-warnings" role="status">
                        {tooMuch && !shortfallNote?.lines.length && (
                          <li>
                            {action === "deposit"
                              ? t("More than your wallet balance.")
                              : t("More than your shielded balance.")}
                          </li>
                        )}
                        {warnings.map((warning) => (
                          <li key={warning}>{say(warning)}</li>
                        ))}
                      </ul>
                    )}
                    {fundingMessage && (
                      <div className="shield-funding-status">
                        <p role="status">
                          {networkSwitch?.message ?? fundingMessage}
                        </p>
                        {useLocalWallet && fundingAction === walletAction && (
                          <button
                            type="button"
                            className="text-button"
                            disabled={disabled}
                            onClick={useLocalWallet}
                          >
                            {t("Use funded local test wallet")}
                          </button>
                        )}
                      </div>
                    )}
                    <button
                      type={fundingAction ? "button" : "submit"}
                      className="button primary shield-cta"
                      disabled={
                        fundingAction
                          ? disabled || networkSwitch?.pending
                          : !ready
                      }
                      onClick={fundingAction}
                    >
                      {fundingAction
                        ? (walletActionLabel ??
                          t("Use funded local test wallet"))
                        : action === "deposit"
                          ? t("Deposit")
                          : t("Withdraw")}{" "}
                      <span aria-hidden="true">→</span>
                    </button>
                  </>
                )}
                {!toAddress && (
                  <p className="shield-note">
                    {action === "deposit"
                      ? t(
                          "The deposit is public. What happens after it is not.",
                        )
                      : t(
                          "The withdrawal is public, but not which deposit it came from.",
                        )}
                    {demo ? ` ${t("Demo funds only.")}` : ""}
                  </p>
                )}
              </form>
            </ActionCard>
          </div>
          {/* Fills the space under the card while a taller review is open. */}
          <div className="shield-fill">
            <section
              className="panel shield-panel"
              aria-label={t("Pool activity")}
            >
              {activity}
            </section>
          </div>
        </div>

        <div className="shield-column shield-side">
          <section
            className="panel shield-panel shield-when"
            aria-label={t("Withdrawal privacy")}
          >
            <header className="shield-panel-head">
              <h3>{t("Withdrawal privacy")}</h3>
              <span className={`shield-pill is-${timing.tone}`}>
                {say(timing.label)}
                {!loading && (
                  <PrivacyInfo symbol={symbol} from={guidance.from} />
                )}
              </span>
            </header>
            {loading && (
              <div className="shield-meters" aria-hidden="true">
                <div>
                  <div className="shield-meter-label">
                    <span className="balance-skeleton shield-skeleton-label" />
                    <span className="balance-skeleton shield-skeleton-count" />
                  </div>
                  <span className="balance-skeleton shield-skeleton-meter" />
                </div>
              </div>
            )}
            {!loading && (
              <div className="shield-meters">
                {meters.map((meter) => (
                  <div key={meter.label}>
                    <div className="shield-meter-label">
                      <span>{meter.label}</span>
                      <strong>
                        {meter.shown}
                        <small> / {meter.goalText}</small>
                      </strong>
                    </div>
                    <div
                      className="shield-meter"
                      role="meter"
                      aria-label={meter.label}
                      aria-valuemin={0}
                      aria-valuemax={meter.goal}
                      aria-valuenow={Math.min(meter.value, meter.goal)}
                      aria-valuetext={t("{value} of {goal}", {
                        value: meter.shown,
                        goal: meter.goalText,
                      })}
                    >
                      <span
                        style={{
                          width: `${Math.min(100, (meter.value / meter.goal) * 100)}%`,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="shield-advice">{advice}</p>
            <p className="shield-fineprint">
              {t(
                "Each {asset} deposit or private action counts: a withdrawal shows its asset, so any of them could be where it came from.",
                { asset: symbol },
              )}
            </p>
            {guidance.commonAmounts.length > 0 && (
              <div className="shield-amounts">
                <span>{t("Common {asset} amounts", { asset: symbol })}</span>
                <div className="chip-row">
                  {guidance.commonAmounts.map((common) => (
                    <button
                      type="button"
                      key={common}
                      className="chip"
                      disabled={disabled || common > balance}
                      title={
                        common > balance
                          ? t("More than your shielded balance")
                          : t("Withdraw this amount")
                      }
                      onClick={() => useAmount(common)}
                    >
                      {formatAssetUnits(common, symbol)}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {/* Recent activity fills the rest of the panel, to the card's height. */}
            <div className="shield-fill">{activity}</div>
          </section>
          <aside
            ref={setDock}
            className="side-dock shield-dock"
            aria-label={t("Details")}
          />
        </div>
      </section>
    </div>
  );
}
