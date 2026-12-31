import { ArrowDown, ArrowRight, LoaderCircle, ShieldAlert } from "lucide-react";
import { InfoTooltip } from "./InfoTooltip";
import { SwapDetail } from "./SwapDetail";
import {
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { TokenSymbol } from "../types";
import { ModalPanels } from "./ModalPanels";
import { ReviewSteps, type ReviewStep } from "./ReviewSteps";
import { TradeUsd, type TradeValues } from "./TradeUsd";
import { TokenBadge } from "./TokenBadge";
import { en, say, t } from "../../../shared/i18n/core";
import { useGasLevel } from "../gas-level";
import { GasLevelNotice } from "./GasLevelNotice";
import { SettlementPicker, type SettlementShown } from "./SettlementPicker";
import type { SettlementOffer } from "../batch-settlement";
import "./funds-review.css";

/** Text a review keeps in English, in the current language. */
const inLanguage = (value: ReactNode) =>
  typeof value === "string" ? say(value) : value;

/**
 * A value a review is still getting, such as a fee being quoted: a placeholder bar in its row, read
 * out as "Updating…". The review shows at once around it (`ActionReviewDetails.pending`).
 */
export function PendingValue({ wide = false }: { wide?: boolean }) {
  return (
    <span className="review-pending">
      <span
        className={`balance-skeleton review-pending-value${wide ? " is-wide" : ""}`}
        aria-hidden="true"
      />
      <span className="review-pending-text">{t("Updating…")}</span>
    </span>
  );
}

/** A hero amount's size: long ones step down a size, so they stay on one line in the card. */
const amountSize = (text: string) =>
  text.length > 22 ? "is-longest" : text.length > 15 ? "is-long" : undefined;

export function FundsReview({
  symbol,
  amount,
  amountTitle,
  caption,
  kicker,
  receive,
  tradeUsd,
  noteTip,
  details,
  note,
  summary,
  actions,
  progress,
  stepped = false,
  steps,
  choice,
}: {
  symbol: TokenSymbol;
  amount: string;
  /** The exact amount, on hover, when `amount` is rounded for display. */
  amountTitle?: string;
  /** What the amount is for, such as a limit order's price. */
  caption?: ReactNode;
  /** Names the action above the amounts, e.g. "Limit order". */
  kicker?: string;
  /** A trade: what the amount buys, shown under it. */
  receive?: ReviewReceive;
  tradeUsd?: TradeValues;
  /** Background information at the price. Funding constraints stay visible below. */
  noteTip?: string;
  details: { label: string; value: ReactNode }[];
  note: ReactNode;
  summary: ReactNode;
  actions?: ReactNode;
  progress?: ReactNode;
  stepped?: boolean;
  /** Steps the confirmation runs, shown before the details. */
  steps?: readonly ReviewStep[];
  /** Ways to run the action, shown before the details. */
  choice?: ReactNode;
}) {
  const panels = (
    <>
      <section className="action-fields">
        {receive ? (
          <div className="review-trade">
            {kicker && <span className="review-kicker">{say(kicker)}</span>}
            <div className="review-trade-leg">
              <span>{t("Sell")}</span>
              <div>
                <TokenBadge symbol={symbol} />
                <strong className={amountSize(amount)} title={amountTitle}>
                  {amount || <PendingValue wide />}
                </strong>
              </div>
              {tradeUsd?.sell !== undefined && (
                <small>
                  <TradeUsd value={tradeUsd.sell} />
                </small>
              )}
            </div>
            <ArrowDown
              className="review-trade-arrow"
              size={16}
              aria-hidden="true"
            />
            <div className="review-trade-leg">
              <span>{say(receive.label)}</span>
              <div>
                <TokenBadge symbol={receive.symbol} />
                <strong
                  className={amountSize(receive.amount)}
                  title={receive.title}
                >
                  {receive.amount}
                </strong>
              </div>
              {tradeUsd?.buy !== undefined && (
                <small>
                  <TradeUsd value={tradeUsd.buy} sold={tradeUsd.sell} />
                </small>
              )}
            </div>
            {caption && (
              <p className="review-amount-caption">
                {inLanguage(caption)}
                {noteTip && (
                  <span className="review-note-tip">
                    <InfoTooltip label={t("How it works")}>
                      {say(noteTip)}
                    </InfoTooltip>
                  </span>
                )}
              </p>
            )}
          </div>
        ) : (
          <div className="review-amount">
            {kicker && <span className="review-kicker">{say(kicker)}</span>}
            <TokenBadge symbol={symbol} />
            <strong className={amountSize(amount)} title={amountTitle}>
              {amount || <PendingValue wide />}
            </strong>
            {caption && (
              <p className="review-amount-caption">{inLanguage(caption)}</p>
            )}
          </div>
        )}
        {progress ?? (
          <>
            {steps && steps.length > 1 && <ReviewSteps steps={steps} />}
            {choice}
            <dl>
              {details.map(({ label, value }) => (
                <div key={label}>
                  <dt>{say(label)}</dt>
                  <dd>{inLanguage(value)}</dd>
                </div>
              ))}
            </dl>
            {note && <p className="fine-print">{inLanguage(note)}</p>}
          </>
        )}
      </section>
      <aside className="action-review" aria-label={t("Transaction review")}>
        {summary}
      </aside>
    </>
  );
  return (
    <div className="funds-review">
      {stepped ? (
        <ModalPanels className="transaction-body" review>
          {panels}
        </ModalPanels>
      ) : (
        <div className="transaction-body">{panels}</div>
      )}
      {actions && <div className="action-feedback">{actions}</div>}
    </div>
  );
}

/** What a trade's amount buys: "Receive at least 99.19161 DAI", the exact amount on hover. */
export interface ReviewReceive {
  symbol: TokenSymbol;
  amount: string;
  label: string;
  title?: string;
}

export interface ActionReviewDetails {
  title: string;
  symbol: TokenSymbol;
  amount: string;
  /** The exact amount, on hover, when `amount` is rounded for display. */
  amountTitle?: string;
  caption?: ReactNode;
  kicker?: string;
  receive?: ReviewReceive;
  tradeUsd?: TradeValues;
  noteTip?: string;
  details: { label: string; value: ReactNode }[];
  /** `title`: the exact figure, or what the row means, on hover. */
  terms: {
    label: string;
    /** Shown in place of `label`, for a row whose name follows the trade's state. */
    name?: ReactNode;
    value: ReactNode;
    emphasis?: boolean;
    title?: string;
  }[];
  note: ReactNode;
  summaryTitle: string;
  network: string;
  confirmLabel?: string;
  /** More than one step, such as a note split before an order. */
  steps?: readonly ReviewStep[];
  /** A quiet line beside the terms, such as "This needs 2 private proofs", with why in a tooltip. */
  proofNote?: { text: string; tip: string };
  /** Ways to run the action; the first is the default. */
  choice?: ReviewChoice;
  /**
   * When a batchable action settles: now, or in a batch slot of a tier and wait
   * (`SettlementPicker`). Shown instead of `choice`.
   */
  settlement?: SettlementOffer;
  /**
   * A relayer submits the action and its fee pays the gas: the review says when Ethereum's gas is
   * more than 20% over its 30-day median (`GasLevelNotice`).
   */
  relayed?: boolean;
  /** Risk or privacy notice displayed immediately before confirmation. */
  noticesBeforeConfirm?: readonly string[];
  /** A fresh acknowledgement is required for each deposit costing more than 10%. */
  highDepositFee?: { maximum: string };
  /** A new, lookalike or contract recipient: shown, and acknowledged before confirming. */
  recipientCheck?: import("../recipient-checks").RecipientCheck;
  /**
   * The review shows while what it needs is still read, such as the relay fee: what it waits for,
   * said on its confirm button ("Getting fee…"), which stays disabled until it is in. Its rows
   * still being read show `PendingValue`; an empty `amount` does too.
   */
  pending?: string;
}

/** Ways to run one action, such as splitting a note first or holding it whole. */
export interface ReviewChoice {
  legend: string;
  /** The first is the default and the recommended one. */
  options: readonly {
    id: string;
    label: string;
    detail?: string;
    /** What this way changes in the review. */
    review?: Partial<
      Pick<
        ActionReviewDetails,
        | "terms"
        | "note"
        | "proofNote"
        | "amount"
        | "amountTitle"
        | "caption"
        | "recipientCheck"
      >
    >;
  }[];
  /** Told the way picked, and the default whenever the choice is shown anew. */
  onChange?: (id: string) => void;
}

/**
 * A review has no Cancel of its own: its panel's ✕ (and Escape) closes it, back to the ticket or
 * form with what was entered, as Cancel and Edit details did.
 */
type ActionReviewProps = {
  review: ActionReviewDetails;
  busy: boolean;
  /**
   * Preparing a `pending` review stopped: why, in the review, with a retry and the way back to the
   * form. `notice` says it as a status rather than an alert (a wallet notice).
   */
  failure?: {
    text: string;
    notice?: boolean;
    retry: () => void;
    back: () => void;
  };
  confirm?: (recipientName?: string) => void;
  /** Orders and private quotes supply their own action and availability. */
  submit?: { label: string; submit: () => void; disabled?: boolean };
  recipientName?: string;
};

export function ActionReview({
  review,
  busy,
  failure,
  confirm,
  submit,
  recipientName: initialRecipientName,
  progress,
}: ActionReviewProps & { progress?: ReactNode }) {
  const executing = Boolean(progress);
  const [recipientName, setRecipientName] = useState(
    initialRecipientName ?? "",
  );
  const [acknowledged, setAcknowledged] =
    useState<ActionReviewDetails["recipientCheck"]>();
  const [acceptedFee, setAcceptedFee] =
    useState<ActionReviewDetails["highDepositFee"]>();
  const progressRegion = useRef<HTMLElement>(null);
  const choiceName = useId();
  const [picked, setPicked] = useState(0);
  const choice = review.choice;
  useEffect(() => {
    // A new choice starts on its default, and says so to whoever runs the action.
    setPicked(0);
    if (choice) choice.onChange?.(choice.options[0].id);
  }, [choice]);
  const way = choice?.options[picked] ?? choice?.options[0];
  const [settled, setSettled] = useState<SettlementShown>({});
  const shown = { ...review, ...way?.review, ...settled.review };
  // Each fee can spend a different share count and change the privacy check.
  const warnings = shown.recipientCheck?.warnings ?? [];
  const aboutAddress = warnings.some((warning) => warning.kind !== "privacy");
  const aboutPrivacy = warnings.some((warning) => warning.kind === "privacy");
  // A relayed action's review says when gas is high: its fee is priced at the gas price now.
  const gasLevel = useGasLevel(Boolean(review.relayed));
  useEffect(() => {
    if (executing) progressRegion.current?.focus({ preventScroll: true });
  }, [executing]);
  return (
    <FundsReview
      stepped={!executing}
      symbol={review.symbol}
      amount={shown.amount}
      amountTitle={shown.amountTitle}
      caption={shown.caption}
      kicker={review.kicker}
      receive={review.receive}
      tradeUsd={review.tradeUsd}
      noteTip={shown.noteTip}
      steps={review.steps}
      details={
        initialRecipientName === undefined
          ? review.details
          : [
              ...review.details,
              {
                label: t("Recipient name (optional)"),
                value: (
                  <input
                    className="review-recipient-name"
                    aria-label={t("Recipient name (optional)")}
                    placeholder={t("e.g. Alex")}
                    autoComplete="off"
                    maxLength={80}
                    value={recipientName}
                    disabled={busy}
                    onChange={(event) => setRecipientName(event.target.value)}
                  />
                ),
              },
            ]
      }
      note={shown.note}
      choice={
        review.settlement ? (
          <SettlementPicker
            offer={review.settlement}
            busy={busy}
            onShown={setSettled}
          />
        ) : (
          choice && (
            <>
              {
                <fieldset className="review-choice">
                  <legend>{say(choice.legend)}</legend>
                  {choice.options.map((option, index) => (
                    <label key={option.id} className="review-choice-option">
                      <input
                        type="radio"
                        name={choiceName}
                        checked={index === picked}
                        disabled={busy}
                        onChange={() => {
                          setPicked(index);
                          choice.onChange?.(option.id);
                        }}
                      />
                      <span>
                        <strong>{say(option.label)}</strong>
                        {option.detail && <small>{say(option.detail)}</small>}
                      </span>
                    </label>
                  ))}
                </fieldset>
              }
            </>
          )
        )
      }
      progress={
        progress && (
          <section
            ref={progressRegion}
            aria-label={t("Transaction progress")}
            tabIndex={-1}
          >
            {progress}
          </section>
        )
      }
      summary={
        <div className="relay-quote">
          <div className="relay-quote-heading">
            <strong>{say(review.summaryTitle, "notes")}</strong>
            <span className="tag">{say(review.network)}</span>
          </div>
          <dl className="swap-summary">
            {shown.terms.map((term) => (
              <SwapDetail
                key={term.label}
                label={term.name ?? say(term.label)}
                emphasis={term.emphasis}
                title={term.title && say(term.title)}
              >
                {failure &&
                isValidElement(term.value) &&
                term.value.type === PendingValue
                  ? "—"
                  : inLanguage(term.value)}
              </SwapDetail>
            ))}
          </dl>
          <GasLevelNotice level={gasLevel} />
          {shown.proofNote && (
            <p className="review-proof-note">
              <InfoTooltip label={shown.proofNote.text} showLabel>
                {say(shown.proofNote.tip)}
              </InfoTooltip>
            </p>
          )}
        </div>
      }
      actions={
        progress ? undefined : review.pending ? (
          failure ? (
            <>
              <p
                className="position-request-copy review-failure"
                role={failure.notice ? "status" : "alert"}
              >
                {failure.text}
              </p>
              <button
                type="button"
                className="button primary full-width"
                onClick={failure.retry}
              >
                {t("Try again")}
              </button>
              <button
                type="button"
                className="button secondary full-width"
                onClick={failure.back}
              >
                {t("Back to details")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`button primary full-width review-pending-button${submit ? " review-ticket-submit" : ""}`}
              disabled
            >
              <LoaderCircle size={16} className="spin" aria-hidden="true" />
              {say(review.pending)}
            </button>
          )
        ) : !(
            review.noticesBeforeConfirm?.length ||
            warnings.length ||
            confirm ||
            submit
          ) ? undefined : (
          <>
            {review.noticesBeforeConfirm?.map((notice) => (
              <p className="fine-print" key={notice} role="note">
                {say(notice)}
              </p>
            ))}
            {warnings.length > 0 && (
              <div
                className="recipient-checks"
                role="group"
                aria-label={
                  aboutAddress
                    ? t("Check the recipient")
                    : t("Check what this links")
                }
              >
                {warnings.map((warning) => (
                  <p
                    key={warning.message}
                    className={`account-warning recipient-${warning.level}`}
                    role="note"
                  >
                    <ShieldAlert size={16} aria-hidden="true" />
                    <span>{say(warning.message)}</span>
                  </p>
                ))}
                <label className="recipient-acknowledge">
                  <input
                    type="checkbox"
                    checked={acknowledged === shown.recipientCheck}
                    onChange={(event) =>
                      setAcknowledged(
                        event.target.checked ? shown.recipientCheck : undefined,
                      )
                    }
                  />
                  {aboutAddress
                    ? aboutPrivacy
                      ? t(
                          "I checked the whole address with the recipient, and I understand what this can link",
                        )
                      : t("I checked the whole address with the recipient")
                    : t("I understand what this can link")}
                </label>
              </div>
            )}
            {review.highDepositFee && confirm && (
              <label className="recipient-acknowledge">
                <input
                  type="checkbox"
                  checked={acceptedFee === review.highDepositFee}
                  onChange={(event) =>
                    setAcceptedFee(
                      event.target.checked ? review.highDepositFee : undefined,
                    )
                  }
                />
                {t(
                  "I accept a fee of up to {fee}, more than 10% of this deposit.",
                  {
                    fee: review.highDepositFee.maximum,
                  },
                )}
              </label>
            )}
            {confirm && (
              <button
                type="button"
                className="button primary full-width"
                disabled={
                  busy ||
                  Boolean(settled.pending) ||
                  (review.highDepositFee !== undefined &&
                    acceptedFee !== review.highDepositFee) ||
                  (warnings.length > 0 && acknowledged !== shown.recipientCheck)
                }
                onClick={() => {
                  if (warnings.length)
                    void shown.recipientCheck
                      ?.remember()
                      .catch(() => undefined);
                  if (initialRecipientName === undefined) confirm();
                  else confirm(recipientName.trim());
                }}
              >
                {say(shown.confirmLabel ?? en("Confirm"))}{" "}
                <ArrowRight size={17} aria-hidden="true" />
              </button>
            )}
            {submit && (
              <button
                type="button"
                className="button primary full-width review-ticket-submit"
                disabled={busy || Boolean(submit.disabled)}
                onClick={submit.submit}
              >
                {say(submit.label)} <ArrowRight size={17} aria-hidden="true" />
              </button>
            )}
          </>
        )
      }
    />
  );
}
