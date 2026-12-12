import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowRight,
  Camera,
  Clock3,
  Download,
  FileKey2,
  Lock,
  Send,
  ShieldCheck,
} from "lucide-react";
import { formatUnits } from "ethers";
import { ActionCard } from "../../../../shared/ActionCard";
import { illustrations } from "../../../../shared/illustrations";
import type { TokenSymbol } from "../../types";
import { formatAssetUnits } from "../../assets";
import { tokenPickerList } from "../../token-picker";
import { normalizeAmountInput } from "../../math";
import { maxInputNumber } from "../trade/order-book";
import { TokenSelect } from "../TokenSelect";
import { TokenBadge } from "../TokenBadge";
import { FinancialValue } from "../FinancialValue";
import { AddressAvatar } from "../AddressAvatar";
import { useCardHighlight } from "../../use-card-highlight";
import { usePageDock } from "../../dock";
import { pasteText } from "../../clipboard";
import { scanAddress } from "../../address-link";
import { otherAccounts, useSavedAccounts } from "../../saved-accounts";
import { AccountAvatar } from "../account/AccountAvatar";
import {
  freeFunds,
  fundsShortfall,
  shortfallCopy,
  spendFrom,
  type FundsRemedy,
  typedUnits,
  type PositionFunds,
} from "../../position-funds";
import { FundsFrom, FundsShortfallNote } from "../FundsFrom";
import type { UsdPrices } from "../../market-data";
import {
  TransferAddressBook,
  type TransferAddressBookData,
} from "./TransferAddressBook";

/** The camera scanner, loaded only when someone opens it (it brings the QR decoder). */
const AddressScanner = lazy(() => import("../AddressScanner"));

import {
  SealAddressChip,
  addressName,
  type KnownAddress,
} from "../SealAddressChip";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";
import "../shield/shield.css";
import "./transfers.css";

export type TransferStatus =
  | "final"
  | "batch"
  | "unsent"
  | "unclaimed"
  | "expired"
  | "cancelled"
  | "confirming"
  | "ready"
  | "available"
  | "awaiting"
  | "reclaimable"
  | "claimed"
  | "reclaimed"
  | "spent";

const STATUS: Record<TransferStatus, { label: string; tone: string }> = {
  ready: { label: en("Ready to claim"), tone: "good" },
  available: { label: en("Available"), tone: "good" },
  awaiting: { label: en("Awaiting recipient"), tone: "soon" },
  reclaimable: { label: en("Ready to reclaim"), tone: "wait" },
  claimed: { label: en("Claimed"), tone: "done" },
  reclaimed: { label: en("Reclaimed"), tone: "done" },
  confirming: { label: en("Awaiting confirmation"), tone: "soon" },
  spent: { label: en("Spent"), tone: "done" },
  final: { label: en("Sent · final"), tone: "done" },
  batch: { label: en("Waiting in a batch"), tone: "soon" },
  unclaimed: { label: en("Link not claimed yet"), tone: "soon" },
  expired: { label: en("Link expired"), tone: "wait" },
  cancelled: { label: en("Link cancelled"), tone: "done" },
  unsent: { label: en("Not sent"), tone: "wait" },
};

export interface TransferRow {
  id: string;
  /** Unknown for a sent payment: only its encrypted file holds the asset. */
  symbol?: TokenSymbol;
  /** Formatted amount, or a mask while balances are hidden. */
  amount: string;
  direction: "incoming" | "outgoing";
  /** Who it is from or to, as far as this device knows. */
  counterparty: string;
  /** The other side's address, shown with its identicon. */
  address?: string;
  status: TransferStatus;
  /** Timing, such as the end of the recipient-only window. */
  detail?: string;
  actions?: ReactNode;
}

export type RecipientField =
  | { kind: "choices"; options: readonly string[] }
  | {
      kind: "address";
      placeholder: string;
      /** An error for an invalid address, or nothing when it is valid. */
      validate: (value: string) => string | undefined;
    };

/**
 * Private transfers: send from the card, receive by opening a transfer, and
 * follow every transfer below. Reviews open beside the card, in place of the
 * explainer, as on the Shield page whose layout this shares.
 */
export function TransfersPage({
  initialTab = "send",
  tokens,
  balances,
  balancesLoaded = false,
  prices,
  recipient: recipientField,
  transfers,
  receive,
  tools,
  empty,
  disabled = false,
  demo = false,
  hideBalance = false,
  locked,
  children,
  sendMode,
  sendOptions,
  submission,
  onEdit,
  known = [],
  addressBook,
  amountProblem,
  note,
  funds,
  several,
  severalAsked,
  onCancelOrder,
  onActivity,
  onSendNow,
  onSend,
}: {
  /** The tab it opens on: the phone's Send and Receive tiles open their own. */
  initialTab?: "send" | "receive";
  tokens: readonly TokenSymbol[];
  /** Private balance per asset, in units. */
  balances: Partial<Record<TokenSymbol, number>>;
  balancesLoaded?: boolean;
  prices?: UsdPrices;
  /**
   * Per asset, its positions (Idle, Aave). A send pays from one: with them the card names it,
   * starts from the one with the most free, and offers only what that one can pay now.
   */
  funds?: Partial<
    Record<
      TokenSymbol,
      { decimals: number; positions: readonly PositionFunds[] }
    >
  >;
  recipient: RecipientField;
  transfers: readonly TransferRow[];
  /** The Receive tab: open a transfer file or link, request a payment. */
  receive: ReactNode;
  /** Extra controls under the explainer, such as the sandbox clock. */
  tools?: ReactNode;
  empty?: ReactNode;
  disabled?: boolean;
  demo?: boolean;
  /** Mask the private balance, as the eye toggle does elsewhere. */
  hideBalance?: boolean;
  /** No account is open: the card still shows the form, and its button opens one. */
  locked?: { label: string; onClick: () => void };
  /** More controls under the transfer list, such as collecting payments. */
  children?: ReactNode;
  /** Send to an address, or as a payment link. Without it, addresses only. */
  sendMode?: {
    value: "address" | "link";
    onChange: (mode: "address" | "link") => void;
  };
  /** Choices under the recipient: how the money arrives. */
  sendOptions?: (recipient: string, symbol: TokenSymbol) => ReactNode;
  /** Who submits the send, under how it arrives: the intent service or a wallet. */
  submission?: ReactNode;
  /**
   * Any change to the send entered here. A review beside the card shows the send as it was, so it
   * closes: the card is the only place a send is filled in, and Review shows what it says now.
   */
  onEdit?: () => void;
  /** Names for addresses this account knows: contacts and its own addresses. */
  known?: readonly KnownAddress[];
  addressBook?: TransferAddressBookData;
  /** A reason the amount can't be sent this way, such as a link's cap. */
  amountProblem?: (symbol: TokenSymbol, amount: string) => string | undefined;
  /** The line under the button. */
  note?: ReactNode;
  /**
   * Several direct payments in one batch, where the batch route is offered: shown in place of the
   * form, starting from the asset, position, recipient and amount entered; `close` goes back.
   */
  /** Counts each time a payment's review asks for Send to several: it opens in place of the form. */
  severalAsked?: number;
  several?: (
    start: {
      symbol: TokenSymbol;
      position?: string;
      to: string;
      amount: string;
    },
    close: () => void,
  ) => ReactNode;
  /** Opens an open order's cancellation. */
  onCancelOrder?: (id: string) => void;
  /** Opens Activity, where a payment waiting for its batch can be sent now. */
  onActivity?: () => void;
  /** Sends a payment waiting for its batch now (its in-flight record's id), from its review. */
  onSendNow?: (id: string) => void;
  /** `position`: the one the send pays from, when `funds` named it. */
  onSend: (
    symbol: TokenSymbol,
    amount: string,
    recipient: string,
    position?: string,
  ) => void;
}) {
  const highlight = useCardHighlight<HTMLDivElement>(true);
  // Your other accounts on this device, by name: a send to one is a normal private transfer.
  const directory = useSavedAccounts();
  const yours =
    locked || !directory.open
      ? []
      : otherAccounts(directory.accounts, directory.open);
  const named = [...known, ...yours];
  const setDock = usePageDock();
  const [tab, setTab] = useState<"send" | "receive">(initialTab);
  /**
   * Sending to several in one batch (`several`), in place of the form: what it opened with. Kept
   * while it is open: queuing its payments changes the funds the form would pick next.
   */
  const [group, setGroup] =
    useState<Parameters<NonNullable<typeof several>>[0]>();
  /**
   * The asset picker lists the assets held, by value, as the swap ticket's does (token-picker.ts),
   * and names what each can send now: its positions' free funds (orders and actions in flight
   * hold the rest), or the
   * balance when positions aren't known yet. Only what is held can be sent, so nothing else shows.
   */
  const picker = balancesLoaded
    ? tokenPickerList(tokens, {
        // Held: what actions in flight spend too, so an asset they hold all of stays listed, and
        // its card says why nothing can be sent now.
        held: (token) => {
          const held = funds?.[token];
          return held
            ? Number(
                formatUnits(
                  held.positions.reduce(
                    (sum, p) => sum + p.total + p.inFlight.assets,
                    0n,
                  ),
                  held.decimals,
                ),
              )
            : (balances[token] ?? 0);
        },
        available: (token) => {
          const held = funds?.[token];
          return held
            ? Number(
                formatUnits(
                  held.positions.reduce((sum, p) => sum + freeFunds(p), 0n),
                  held.decimals,
                ),
              )
            : (balances[token] ?? 0);
        },
        usd: (token) => prices?.[token]?.usd,
        hidden: hideBalance,
      })
    : undefined;
  const fundedOptions = picker?.options ?? tokens;
  const pickerBalances = picker?.balances;
  const [entry, enter] = useState<{ symbol: TokenSymbol; amount: string }>();
  const setEntry = (next: { symbol: TokenSymbol; amount: string }) => {
    enter(next);
    onEdit?.();
  };
  const symbol =
    entry && fundedOptions.includes(entry.symbol)
      ? entry.symbol
      : !balancesLoaded && fundedOptions.includes("USDC")
        ? "USDC"
        : fundedOptions.at(0);
  const amount = entry && entry.symbol === symbol ? entry.amount : "";
  const setAmount = (amount: string) => {
    if (symbol) setEntry({ symbol, amount });
  };
  const amountField = useRef<HTMLInputElement>(null);
  const [to, address] = useState(
    recipientField.kind === "choices" ? recipientField.options[0] : "",
  );
  const setTo = (next: string) => {
    address(next);
    onEdit?.();
  };
  // A send pays from one of the asset's positions: the one picked, or the one with the most free.
  const [picked, pick] = useState<Partial<Record<TokenSymbol, string>>>({});
  const setPicked = (position: string) => {
    if (symbol) pick((current) => ({ ...current, [symbol]: position }));
    onEdit?.();
  };
  const token = symbol && funds?.[symbol];
  const from = symbol && token && spendFrom(token.positions, picked[symbol]);
  const inTokens = (units: bigint) =>
    Number(formatUnits(units, token?.decimals ?? 18));
  const available = from
    ? inTokens(freeFunds(from))
    : symbol && balances[symbol];
  const value = Number(amount);
  const tooMuch = available !== undefined && value > available;
  // More than the position pays now, though the token holds it: why (open orders, or actions in
  // flight whose change comes back when they settle) and the ways out, before any proof.
  const shortfall =
    tooMuch && token && from
      ? fundsShortfall(
          token.positions,
          from.id,
          typedUnits(amount, token.decimals),
        )
      : undefined;
  const shortfallNote =
    symbol && shortfall && !shortfall.over
      ? shortfallCopy(shortfall, {
          symbol,
          verb: "Send",
          amount: (units) => formatAssetUnits(inTokens(units), symbol),
          named: (units) => formatAssetUnits(inTokens(units), symbol),
          now: Date.now(),
          cancel: Boolean(onCancelOrder),
          sendNow: Boolean(onSendNow),
          activity: Boolean(onActivity),
        })
      : undefined;
  const remedy = (way: FundsRemedy) => {
    if (way.kind === "cancel") return onCancelOrder?.(way.order);
    if (way.kind === "activity") return onActivity?.();
    if (way.kind === "sendNow") return onSendNow?.(way.id);
    setPicked(way.position);
    if (way.amount !== undefined)
      setAmount(maxInputNumber(inTokens(way.amount), 8));
  };
  const byLink = sendMode?.value === "link";
  const addressError =
    recipientField.kind === "address" && to && !byLink
      ? recipientField.validate(to)
      : undefined;
  const openGroup = () =>
    symbol &&
    setGroup({
      symbol,
      position: from?.id,
      to: byLink || addressError ? "" : to,
      amount,
    });
  useEffect(() => {
    if (severalAsked) {
      setTab("send");
      openGroup();
    }
    // Only a review's ask opens it, with what the card holds then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [severalAsked]);
  const [pasteProblem, setPasteProblem] = useState("");
  /** The camera is open to scan the recipient's QR code. */
  const [scanning, setScanning] = useState(false);
  const limit = symbol && amount ? amountProblem?.(symbol, amount) : undefined;
  const ready =
    Boolean(symbol) &&
    value > 0 &&
    !tooMuch &&
    !limit &&
    !disabled &&
    (byLink || (Boolean(to) && !addressError));
  /** A pasted or picked address: links and QR text become the bare address. */
  const takeAddress = (text: string) => {
    setPasteProblem("");
    try {
      setTo(scanAddress(text));
    } catch (error) {
      setTo(text.trim());
      setPasteProblem((error as Error).message);
    }
  };
  const count = (status: TransferStatus) =>
    transfers.filter((transfer) => transfer.status === status).length;
  const steps = (
    <ol className="transfer-steps">
      <li>
        <Send size={15} aria-hidden="true" />
        <div>
          <strong>{t("Send")}</strong>
          <span>
            {t(
              "The amount, asset and recipient stay private. Only a new note joins the pool.",
            )}
          </span>
        </div>
      </li>
      <li>
        <ShieldCheck size={15} aria-hidden="true" />
        <div>
          <strong>{t("They claim it")}</strong>
          <span>
            {t(
              "They open the transfer you share. For 7 days, only they can claim it.",
            )}
          </span>
        </div>
      </li>
      <li>
        <Clock3 size={15} aria-hidden="true" />
        <div>
          <strong>{t("Unclaimed? Take it back")}</strong>
          <span>
            {t("After 7 days you can reclaim it. It keeps earning until then.")}
          </span>
        </div>
      </li>
    </ol>
  );
  return (
    <div className="shield-page transfers-page">
      <section className="shield-main">
        <div className="shield-column">
          <div className="shield-account" ref={highlight}>
            <ActionCard
              actions={["send", "receive"]}
              value={tab}
              onChange={(next) => setTab(next as "send" | "receive")}
              className="shield-card"
              animateHeight
            >
              {tab === "send" && group && several ? (
                several(group, () => setGroup(undefined))
              ) : tab === "send" ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (locked) locked.onClick();
                    else if (symbol && ready)
                      onSend(symbol, amount, byLink ? "" : to, from?.id);
                  }}
                >
                  <div className="shield-card-heading">
                    <div>
                      <h3>{t("Send privately")}</h3>
                      <p>
                        {t("Nobody outside sees who paid whom, or how much.")}
                      </p>
                    </div>
                    <img
                      src={illustrations.transfer}
                      width="72"
                      height="52"
                      alt=""
                    />
                  </div>
                  {/* To whom first, then the asset and amount. */}
                  {sendMode && (
                    <div
                      className="transfer-mode"
                      role="group"
                      aria-label={t("Send to")}
                    >
                      {(
                        [
                          ["address", t("To an address")],
                          ["link", t("As a link")],
                        ] as const
                      ).map(([mode, text]) => (
                        <button
                          type="button"
                          key={mode}
                          aria-pressed={sendMode.value === mode}
                          disabled={disabled}
                          onClick={() => sendMode.onChange(mode)}
                        >
                          {text}
                        </button>
                      ))}
                    </div>
                  )}
                  {!byLink && (
                    <div className="transfer-recipient">
                      <span id="transfer-recipient-label">{t("To")}</span>
                      {recipientField.kind === "choices" ? (
                        <div
                          className="transfer-recipient-choices"
                          role="radiogroup"
                          aria-labelledby="transfer-recipient-label"
                        >
                          {recipientField.options.map((option) => (
                            <button
                              type="button"
                              key={option}
                              role="radio"
                              aria-checked={to === option}
                              disabled={disabled}
                              onClick={() => setTo(option)}
                            >
                              <AddressAvatar address={option} size={22} seal />
                              {say(option)}
                            </button>
                          ))}
                        </div>
                      ) : to && !addressError ? (
                        // A valid address reads as a person, not a string.
                        <div className="transfer-recipient-chosen">
                          <SealAddressChip
                            address={to}
                            name={addressName(to, named)}
                          />
                          <button
                            type="button"
                            className="text-button"
                            disabled={disabled}
                            aria-label={t("Change recipient")}
                            onClick={() => {
                              setTo("");
                              setPasteProblem("");
                            }}
                          >
                            {t("Change")}
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="transfer-recipient-entry">
                            <input
                              className="transfer-address"
                              aria-labelledby="transfer-recipient-label"
                              placeholder={say(recipientField.placeholder)}
                              spellCheck={false}
                              autoComplete="off"
                              value={to}
                              disabled={disabled}
                              aria-invalid={Boolean(addressError)}
                              aria-describedby={
                                addressError
                                  ? "transfer-recipient-error"
                                  : undefined
                              }
                              onPaste={(event) => {
                                event.preventDefault();
                                takeAddress(
                                  event.clipboardData.getData("text/plain"),
                                );
                              }}
                              onChange={(event) => {
                                setPasteProblem("");
                                setTo(event.target.value.trim());
                              }}
                            />
                            <button
                              type="button"
                              className="button secondary"
                              disabled={disabled}
                              onClick={() =>
                                void pasteText()
                                  .then(takeAddress)
                                  .catch((error) =>
                                    setPasteProblem((error as Error).message),
                                  )
                              }
                            >
                              {t("Paste")}
                            </button>
                            <button
                              type="button"
                              className="button secondary icon-only"
                              disabled={disabled}
                              aria-label={t("Scan SEAL address QR code")}
                              title={t("Scan a QR code")}
                              onClick={() => setScanning(true)}
                            >
                              <Camera size={18} aria-hidden="true" />
                            </button>
                          </div>
                          {scanning && !disabled && (
                            <Suspense
                              fallback={
                                <p className="fine-print">
                                  {t("Opening camera…")}
                                </p>
                              }
                            >
                              <AddressScanner
                                close={() => setScanning(false)}
                                onScan={(address) => {
                                  setScanning(false);
                                  takeAddress(address);
                                }}
                              />
                            </Suspense>
                          )}
                          {(addressError || pasteProblem) && (
                            <small
                              id="transfer-recipient-error"
                              className="transfer-error"
                              role="alert"
                            >
                              {say(addressError || pasteProblem)}
                            </small>
                          )}
                          {!to && yours.length > 0 && (
                            <div
                              className="transfer-contacts transfer-accounts"
                              role="group"
                              aria-label={t("Your accounts")}
                            >
                              <span
                                className="transfer-group-label"
                                aria-hidden="true"
                              >
                                {t("Your accounts")}
                              </span>
                              {yours.map((account) => (
                                <button
                                  type="button"
                                  key={account.id}
                                  disabled={disabled}
                                  onClick={() => setTo(account.address)}
                                >
                                  <AccountAvatar account={account} size={24} />
                                  {account.name}
                                </button>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  <div className="shield-amount">
                    <div className="shield-amount-label">
                      <label htmlFor="transfer-amount">{t("Amount")}</label>
                      {locked ? (
                        <span className="shield-max transfer-locked">
                          <Lock size={12} aria-hidden="true" />{" "}
                          {t("Private balance locked")}
                        </span>
                      ) : (
                        symbol && (
                          <button
                            type="button"
                            className="shield-max"
                            disabled={disabled || !available}
                            onClick={() =>
                              available &&
                              setAmount(maxInputNumber(available, 8))
                            }
                          >
                            <Rich
                              text="Private: <amount>{amount}</amount>"
                              values={{
                                amount: formatAssetUnits(
                                  available ?? 0,
                                  symbol,
                                ),
                              }}
                              tags={{
                                amount: (text) => (
                                  <FinancialValue
                                    hidden={hideBalance}
                                    available={available !== undefined}
                                  >
                                    {text}
                                  </FinancialValue>
                                ),
                              }}
                            />
                          </button>
                        )
                      )}
                    </div>
                    <div className="shield-amount-row">
                      <input
                        id="transfer-amount"
                        ref={amountField}
                        inputMode="decimal"
                        autoComplete="off"
                        placeholder="0"
                        value={amount}
                        disabled={disabled || !symbol}
                        onChange={(event) =>
                          setAmount(normalizeAmountInput(event.target.value))
                        }
                      />
                      {symbol ? (
                        <TokenSelect
                          label={t("Transfer asset")}
                          value={symbol}
                          options={fundedOptions}
                          balances={pickerBalances}
                          onChange={(next) =>
                            setEntry({ symbol: next, amount: "" })
                          }
                          disabled={disabled}
                        />
                      ) : (
                        <span className="transfer-no-assets">
                          {t("No funded assets")}
                        </span>
                      )}
                    </div>
                  </div>
                  {symbol &&
                    token &&
                    from &&
                    token.positions.some(
                      (p) => p.id !== from.id && p.total > 0n,
                    ) && (
                      <div className="shield-route shield-from">
                        <span>{t("From")}</span>
                        <FundsFrom
                          label={t("Send from")}
                          positions={token.positions}
                          chosen={from.id}
                          amount={(units) =>
                            hideBalance
                              ? "••••"
                              : formatAssetUnits(
                                  Number(maxInputNumber(inTokens(units), 8)) ||
                                    0,
                                  symbol,
                                )
                          }
                          onChoose={(p) => setPicked(p.id)}
                          disabled={disabled}
                        />
                      </div>
                    )}
                  {symbol && sendOptions?.(byLink ? "" : to, symbol)}
                  {!locked && submission}
                  {shortfallNote?.lines.length && !locked ? (
                    <FundsShortfallNote
                      lines={shortfallNote.lines}
                      remedies={shortfallNote.remedies}
                      onRemedy={remedy}
                      disabled={disabled}
                    />
                  ) : null}
                  {((tooMuch && !shortfallNote?.lines.length) || limit) &&
                    !locked && (
                      <ul className="shield-warnings" role="status">
                        {tooMuch && !shortfallNote?.lines.length && (
                          <li>{t("More than your private balance.")}</li>
                        )}
                        {limit && <li>{say(limit)}</li>}
                      </ul>
                    )}
                  <button
                    type="submit"
                    className="button primary shield-cta"
                    disabled={locked ? disabled : !ready}
                  >
                    {locked
                      ? say(locked.label)
                      : byLink
                        ? t("Review payment link")
                        : t("Review transfer")}{" "}
                    <span aria-hidden="true">→</span>
                  </button>
                  {several && symbol && !byLink && !locked && (
                    <button
                      type="button"
                      className="text-button transfer-several"
                      disabled={disabled}
                      onClick={openGroup}
                    >
                      {t("Send to several in one batch")}
                    </button>
                  )}
                  <p className="shield-note">
                    {note ??
                      t(
                        "Only they can claim it for 7 days; then you can take it back.",
                      )}
                    {demo ? ` ${t("Demo funds only.")}` : ""}
                  </p>
                </form>
              ) : (
                <div className="transfer-receive-tab">
                  <div className="shield-card-heading">
                    <div>
                      <h3>{t("Receive")}</h3>
                      <p>{t("Claim a transfer someone sent you.")}</p>
                    </div>
                    <Download size={30} aria-hidden="true" />
                  </div>
                  {receive}
                </div>
              )}
            </ActionCard>
          </div>
          {/* Under the card while a taller review is open. */}
          <div className="shield-fill">
            <section
              className="panel shield-panel"
              aria-label={t("How it works")}
            >
              {steps}
            </section>
          </div>
        </div>

        <div className="shield-column shield-side">
          <section
            className="panel shield-panel shield-when transfer-explainer"
            aria-label={t("How private transfers work")}
          >
            <header className="shield-panel-head">
              <h3>{t("How private transfers work")}</h3>
            </header>
            {steps}

            <div className="shield-fill transfer-art">
              <img src={illustrations.transfer} alt="" />
            </div>
            <dl className="transfer-counts">
              <div>
                <dd>{count("ready") + count("available")}</dd>
                <dt>{t("to claim")}</dt>
              </div>
              <div>
                <dd>{count("awaiting")}</dd>
                <dt>{t("awaiting recipient")}</dt>
              </div>
              <div>
                <dd>{count("reclaimable")}</dd>
                <dt>{t("reclaimable")}</dt>
              </div>
            </dl>
            {tools && <div className="transfer-tools-row">{tools}</div>}
          </section>
          <aside
            ref={setDock}
            className="side-dock shield-dock"
            aria-label={t("Details")}
          />
        </div>
      </section>

      <section
        className="panel shield-panel transfer-list"
        aria-label={t("Your transfers")}
      >
        <header className="shield-panel-head">
          <h3>{t("Your transfers")}</h3>
          {demo && <span className="example-tag">{t("Demo")}</span>}
        </header>
        {transfers.length ? (
          <ul>
            {transfers.map((transfer) => (
              <li key={transfer.id}>
                {transfer.symbol ? (
                  <TokenBadge symbol={transfer.symbol} />
                ) : (
                  <span className="transfer-file-icon" aria-hidden="true">
                    <FileKey2 size={18} />
                  </span>
                )}
                <span className="transfer-row-main">
                  <strong>{transfer.amount}</strong>
                  {transfer.address ? (
                    <SealAddressChip
                      address={transfer.address}
                      name={addressName(transfer.address, known)}
                      size={20}
                      caption={say(transfer.counterparty)}
                    />
                  ) : (
                    <small>{say(transfer.counterparty)}</small>
                  )}
                </span>
                <span className="transfer-row-state">
                  <span
                    className={`transfer-status is-${STATUS[transfer.status].tone}`}
                  >
                    {say(STATUS[transfer.status].label)}
                  </span>
                  {transfer.detail && <small>{say(transfer.detail)}</small>}
                </span>
                <span className="transfer-row-actions">{transfer.actions}</span>
              </li>
            ))}
          </ul>
        ) : (
          (empty ?? (
            <p className="shield-empty">
              {t("Transfers you send or receive appear here.")}{" "}
              <button
                type="button"
                className="text-button"
                onClick={() => setTab("send")}
              >
                {t("Send one")} <ArrowRight size={14} aria-hidden="true" />
              </button>
            </p>
          ))
        )}
      </section>
      {addressBook && (
        <TransferAddressBook
          {...addressBook}
          disabled={disabled}
          onSelect={(address) => {
            takeAddress(address);
            setTab("send");
            sendMode?.onChange("address");
            requestAnimationFrame(() => {
              highlight.current?.scrollIntoView({ block: "nearest" });
              amountField.current?.focus({ preventScroll: true });
            });
          }}
        />
      )}
      {children}
    </div>
  );
}
