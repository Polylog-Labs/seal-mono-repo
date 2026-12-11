import { NO_TIMEOUT_DEADLINE } from "../intent-timeout";
import { RelayerStatus, useRelayerAvailability } from "./RelayerStatus";
import { useEffect, useId, useRef, useState } from "react";
import { Layers3, ShieldCheck, Wallet, Zap } from "lucide-react";
import { savedShareDisplayValue } from "../batch";
import type { BatchOptions, RelayQuote, SpendableNote } from "../batch";
import type { Snapshot, TokenSymbol } from "../types";
import { TokenBadge } from "./TokenBadge";
import { assetAmount } from "../math";
import { RelayFeeDetails } from "./RelayFeeDetails";
import { RelayQuoteFeedback, type RelayQuoteState } from "./RelayQuoteFeedback";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./transfer-controls.css";
import { formatTokenAmount } from "../token-amount";

export function batchSelection(notes: SpendableNote[], options: BatchOptions) {
  const chosen =
    options.grouping === "custom"
      ? notes.filter((note) => options.selectedIds?.includes(note.id))
      : notes;
  return {
    notes: chosen,
    transactions:
      options.reviewedPlan?.steps.length ??
      Math.ceil(chosen.length / (options.grouping === "separate" ? 1 : 8)),
    assets: new Set(chosen.map((note) => note.token)).size,
  };
}
export function batchReady(
  options: BatchOptions,
  now: number,
  operation: RelayQuote["operation"],
): boolean {
  return (
    (options.submission === "direct" || options.submission === "relayer") &&
    !(options.grouping === "custom" && !options.selectedIds?.length) &&
    !(
      operation === "transfer" &&
      options.grouping === "custom" &&
      new Set(options.selectedIds).size > 8 &&
      !options.reviewedPlan
    ) &&
    (options.submission !== "relayer" ||
      Boolean(options.quote && Number(options.quote.deadline) > now))
  );
}
export function feeDisplay(quote: RelayQuote, snapshot: Snapshot): string {
  const state = snapshot.tokens.find(
    (value) =>
      value.token.address.toLowerCase() === quote.feeAsset.toLowerCase(),
  );
  if (!state) return en("Fee asset unavailable");
  try {
    const amount =
      quote.operation === "withdraw"
        ? BigInt(quote.fee)
        : savedShareDisplayValue(state, BigInt(quote.fee));
    return `${quote.operation === "withdraw" ? "" : "≈ "}${formatTokenAmount(
      amount,
      state.token.decimals,
      state.token.symbol,
      "up",
    )} ${state.token.symbol}`;
  } catch {
    return en("Fee exceeds the pool’s available shares");
  }
}

export function BatchControls({
  snapshot,
  notes,
  options,
  onChange,
  operation,
  quote,
  preparationQuote,
  disabled = false,
  autoDisabled = false,
  relayAvailable = false,
  automatic = false,
  nowSeconds = Date.now() / 1000,
  allowRefunds = false,
  relayerOnly = false,
  onQuoteState,
}: {
  snapshot: Snapshot;
  notes: SpendableNote[];
  options: BatchOptions;
  onChange: (options: BatchOptions) => void;
  operation: RelayQuote["operation"];
  quote: (feeAsset: TokenSymbol, signal?: AbortSignal) => Promise<RelayQuote>;
  preparationQuote?: (
    feeAsset: TokenSymbol,
    signal?: AbortSignal,
  ) => Promise<RelayQuote>;
  onQuoteState?: (state: RelayQuoteState | undefined) => void;
  disabled?: boolean;
  autoDisabled?: boolean;
  relayAvailable?: boolean;
  automatic?: boolean;
  nowSeconds?: number;
  allowRefunds?: boolean;
  relayerOnly?: boolean;
}) {
  const id = useId();
  const available = useRelayerAvailability(operation, relayAvailable);
  const manual = useRef(false);
  useEffect(() => {
    if (disabled || autoDisabled || manual.current) return;
    const preferred = available || relayerOnly ? "relayer" : "direct";
    if (options.submission !== preferred)
      onChange({ ...options, submission: preferred, quote: undefined });
  }, [available, disabled, autoDisabled, relayerOnly, options, onChange]);
  const [quoteState, setQuoteState] = useState<RelayQuoteState>();
  const quoteBusy = quoteState?.phase === "loading";
  const requestId = useRef(0);
  const request = useRef<AbortController | undefined>(undefined);
  const currentOptions = useRef(options);
  currentOptions.current = options;
  useEffect(() => {
    onQuoteState?.(quoteState);
  }, [onQuoteState, quoteState]);
  useEffect(() => () => onQuoteState?.(undefined), [onQuoteState]);
  const selected = batchSelection(notes, options);
  const grouping = options.grouping ?? "combine";
  const overLimit =
    operation === "transfer" &&
    grouping === "custom" &&
    selected.notes.length > 8 &&
    !options.reviewedPlan;
  const partialWithdrawal = automatic && operation === "withdraw";
  const submission = options.submission;
  const feeAssets = snapshot.tokens.filter((state) =>
    notes.some((note) => note.token === state.token.symbol),
  );
  const hasFeeNotes = feeAssets.length > 0;
  const feeAsset = feeAssets.some(
    (state) => state.token.symbol === options.feeAsset,
  )
    ? options.feeAsset
    : (feeAssets[0]?.token.symbol ?? snapshot.tokens[0]?.token.symbol);
  const expired = Boolean(
    options.quote && Number(options.quote.deadline) <= nowSeconds,
  );
  const locked = disabled;
  const quoteMinutes = (value: RelayQuote) =>
    Math.max(1, Math.ceil((Number(value.deadline) - nowSeconds) / 60));
  async function getQuote() {
    if (!feeAsset) return;
    const attempt = ++requestId.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setQuoteState({ phase: "loading", startedAt: Date.now() });
    try {
      const [result, preparation] = await Promise.all([
        quote(feeAsset, controller.signal),
        preparationQuote?.(feeAsset, controller.signal),
      ]);
      if (attempt === requestId.current && currentOptions.current === options) {
        setQuoteState(undefined);
        onChange({
          ...options,
          feeAsset,
          quote: result,
          preparationQuote: preparation,
        });
      }
    } catch (error) {
      if (attempt === requestId.current && currentOptions.current === options)
        setQuoteState({
          phase: "error",
          message:
            error instanceof Error
              ? error.message
              : en("Could not get an execution fee. Try again."),
          retry: () => void getQuote(),
        });
    }
  }
  useEffect(() => {
    setQuoteState(undefined);
    if (
      submission === "relayer" &&
      available &&
      !disabled &&
      !options.quote &&
      hasFeeNotes
    )
      void getQuote();
    return () => {
      requestId.current++;
      request.current?.abort();
    };
    // Quotes belong to this exact selection; getQuote discards stale responses.
  }, [
    submission,
    feeAsset,
    operation,
    options,
    disabled,
    available,
    hasFeeNotes,
  ]);
  return (
    <section className="batch-controls" aria-label={t("Transaction options")}>
      <details
        className="advanced-settings"
        open={grouping !== "combine" ? true : undefined}
      >
        <summary>{t("Advanced payment selection")}</summary>
        <div className="batch-heading">
          <Layers3 size={18} />
          <strong>{t("Transaction grouping")}</strong>
          <span>{t("Up to 8 notes per proof")}</span>
        </div>
        <div
          className="segmented-control"
          role="group"
          aria-label={t("Transaction grouping")}
        >
          {(["combine", "separate", "custom"] as const).map((value) => (
            <button
              key={value}
              type="button"
              disabled={locked}
              aria-pressed={grouping === value}
              onClick={() =>
                onChange({
                  ...options,
                  grouping: value,
                  selectedIds:
                    value === "custom"
                      ? (options.selectedIds ?? notes.map((note) => note.id))
                      : undefined,
                })
              }
            >
              {value === "combine"
                ? t("Combine")
                : value === "separate"
                  ? t("Separate")
                  : t("Custom")}
            </button>
          ))}
        </div>
        <p className="batch-explanation">
          {grouping === "separate"
            ? t(
                "One note per transaction. Timing, submitting wallets and withdrawal destinations can still link transactions.",
              )
            : grouping === "custom"
              ? t(
                  "Choose the notes and assets to group together. Each transaction consumes at most 8 notes.",
                )
              : t(
                  "Combine notes across assets and consolidate each remaining balance. The transaction groups their nullifiers publicly.",
                )}
        </p>
        {allowRefunds && (
          <label className="batch-check">
            <input
              type="checkbox"
              checked={Boolean(options.includeRefunds)}
              disabled={locked}
              onChange={(event) =>
                onChange({
                  ...options,
                  includeRefunds: event.target.checked,
                  selectedIds: undefined,
                  grouping: grouping === "custom" ? "combine" : grouping,
                })
              }
            />
            <span>{t("Include payments I can reclaim")}</span>
          </label>
        )}
        {grouping === "custom" && (
          <div className="batch-note-picker" aria-label={t("Choose notes")}>
            <div className="batch-picker-actions">
              <span>
                {t("{selected} of {total} selected", {
                  selected: selected.notes.length,
                  total: notes.length,
                })}
              </span>
              <button
                type="button"
                className="text-button"
                disabled={locked || !notes.length}
                onClick={() =>
                  onChange({
                    ...options,
                    selectedIds:
                      selected.notes.length === notes.length
                        ? []
                        : notes.map((note) => note.id),
                  })
                }
              >
                {selected.notes.length === notes.length
                  ? t("Clear selection")
                  : t("Select all")}
              </button>
            </div>
            {notes.length ? (
              notes.map((note) => {
                const decimals = snapshot.tokens.find(
                  (state) => state.token.symbol === note.token,
                )!.token.decimals;
                const noteId = note.commitment
                  .toString(16)
                  .padStart(64, "0")
                  .slice(-8);
                return (
                  <label className="batch-note" key={note.id}>
                    <input
                      type="checkbox"
                      checked={Boolean(options.selectedIds?.includes(note.id))}
                      disabled={locked}
                      onChange={(event) =>
                        onChange({
                          ...options,
                          selectedIds: event.target.checked
                            ? [...(options.selectedIds ?? []), note.id]
                            : (options.selectedIds ?? []).filter(
                                (value) => value !== note.id,
                              ),
                        })
                      }
                    />
                    <TokenBadge symbol={note.token} small />
                    <span>
                      <strong>{note.token}</strong>
                      <small>
                        {note.kind === 1
                          ? t("Balance · ID {id}", { id: noteId })
                          : note.kind === 2
                            ? t("Incoming payment · ID {id}", { id: noteId })
                            : t("Available refund · ID {id}", { id: noteId })}
                      </small>
                    </span>
                    <strong>
                      {assetAmount(note.amount, note.token, decimals)}
                    </strong>
                  </label>
                );
              })
            ) : (
              <p className="fine-print">
                {t(
                  "No spendable notes. Synchronize your account or deposit first.",
                )}
              </p>
            )}
          </div>
        )}
        <div className="batch-summary" role="status">
          <span>
            {automatic && grouping !== "custom"
              ? plural(
                  selected.notes.length,
                  "{count} available note",
                  "{count} available notes",
                  { count: selected.notes.length },
                )
              : plural(selected.notes.length, "{count} note", "{count} notes", {
                  count: selected.notes.length,
                })}{" "}
            · {plural(selected.assets, "# asset", "# assets")}
          </span>
          <strong>
            {overLimit
              ? t("Select at most 8 notes")
              : automatic && grouping !== "custom"
                ? t("Inputs selected when proving")
                : partialWithdrawal && selected.transactions > 1
                  ? plural(
                      selected.transactions,
                      "Up to {count} proof · up to {count} transaction",
                      "Up to {count} proofs · up to {count} transactions",
                      { count: selected.transactions },
                    )
                  : plural(
                      selected.transactions,
                      "{count} proof · {count} transaction",
                      "{count} proofs · {count} transactions",
                      { count: selected.transactions },
                    )}
          </strong>
        </div>
        {overLimit && (
          <p className="form-error" role="alert">
            {t(
              "A transfer can consume at most 8 notes. Select fewer notes, or use Claim & combine first.",
            )}
          </p>
        )}
        {!overLimit && !automatic && selected.transactions > 1 && (
          <p className="batch-limit">
            {plural(
              selected.transactions,
              "This action needs {count} transaction. Each included batch settles independently and remains subject to chain finality. If a later batch fails, you can retry the remaining notes.",
              "This action needs {count} transactions. Each included batch settles independently and remains subject to chain finality. If a later batch fails, you can retry the remaining notes.",
              { count: selected.transactions },
            )}
          </p>
        )}
      </details>
      <div className="batch-heading batch-subheading">
        <Wallet size={17} />
        <strong>{t("How to pay network costs")}</strong>
      </div>
      <div
        className="proof-submission-choices"
        role="group"
        aria-label={t("Transaction submission")}
      >
        {!relayerOnly && (
          <button
            type="button"
            aria-label={t("My wallet")}
            disabled={locked}
            aria-pressed={submission === "direct"}
            onClick={() => {
              manual.current = true;
              onChange({ ...options, submission: "direct", quote: undefined });
            }}
          >
            <strong>
              <Wallet size={16} /> {t("My wallet")}
            </strong>
            <span>
              {t("You pay gas in ETH. Your wallet’s action is public.")}
            </span>
            {operation === "transfer" && (
              <span>{t("The recipient’s SEAL address stays private.")}</span>
            )}
          </button>
        )}
        <button
          type="button"
          aria-label={t("ZK Intent Service")}
          disabled={locked || !available}
          aria-pressed={submission === "relayer"}
          onClick={() => {
            manual.current = true;
            onChange({
              ...options,
              submission: "relayer",
              feeAsset,
              quote: undefined,
            });
          }}
        >
          <strong>
            <Zap size={16} /> {t("ZK Intent Service")}{" "}
            {relayAvailable && <RelayerStatus />}
          </strong>
          <span>
            {t(
              "No ETH needed. The intent service pays gas; its quoted fee comes from your private balance.",
            )}
          </span>
          {!relayAvailable && <span>{t("Unavailable on this network")}</span>}
        </button>
      </div>
      {submission === "relayer" &&
        grouping === "separate" &&
        selected.assets > 1 && (
          <p className="batch-limit">
            {t(
              "Each separate transaction must fund its own fee in the chosen asset.",
            )}
            {relayerOnly
              ? t("For notes in other assets, choose Combine.")
              : t("For notes in other assets, choose My wallet or Combine.")}
          </p>
        )}
      {submission === "direct" ? (
        <p className="batch-explanation">
          {t("You pay network gas. Your submitting wallet address is public.")}
        </p>
      ) : submission === "relayer" ? (
        <div className="relay-review">
          <p className="batch-explanation">
            {t(
              "The intent service pays gas and receives the fee below from your selected funds. Your proof is generated on this device.",
            )}
          </p>
          <details className="relayer-privacy">
            <summary>{t("What can the intent service see?")}</summary>
            <p>
              {t(
                "The operator sees your IP address, request timing, proof, public nullifiers and commitments, and its fee. For withdrawals, it also sees the destination, assets and amounts. For private transfers, it does not see your account balance, whom you’re sending to, or even your SEAL address. Your spending keys and note openings stay on your device. The operator can link requests submitted together.",
              )}
            </p>
          </details>
          <div className="relay-quote-row">
            <label htmlFor={`${id}-fee`}>
              {t("Fee asset")}
              <select
                id={`${id}-fee`}
                aria-label={t("Fee asset")}
                value={feeAsset}
                disabled={locked}
                onChange={(event) =>
                  onChange({
                    ...options,
                    feeAsset: event.target.value as TokenSymbol,
                    quote: undefined,
                  })
                }
              >
                {feeAssets.map((state) => (
                  <option key={state.token.symbol} value={state.token.symbol}>
                    {state.token.symbol}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button secondary small-button"
              disabled={locked || quoteBusy || !feeAssets.length}
              onClick={() => void getQuote()}
            >
              {quoteBusy
                ? t("Getting fee…")
                : options.quote
                  ? t("Refresh fee quote")
                  : t("Get fee quote")}
            </button>
          </div>
          {options.quote && (
            <div
              className={`relay-fee ${expired ? "expired" : ""}`}
              role="status"
            >
              <ShieldCheck size={17} />
              <div>
                <strong>
                  {t("{fee} per transaction", {
                    fee: say(feeDisplay(options.quote, snapshot)),
                  })}
                </strong>
                {options.quote.networkCost?.usdcAmount &&
                  feeAsset !== "USDC" && (
                    <span>
                      {t("≈ {amount} USDC equivalent", {
                        amount: formatTokenAmount(
                          BigInt(options.quote.networkCost.usdcAmount),
                          6,
                          "USDC",
                          "up",
                        ),
                      })}
                    </span>
                  )}
                <span>
                  {expired
                    ? t("Quote expired. Refresh before continuing.")
                    : BigInt(options.quote.deadline) === NO_TIMEOUT_DEADLINE
                      ? t(
                          "No execution timeout. The reviewed fee and terms remain authorized.",
                        )
                      : operation === "withdraw"
                        ? plural(
                            quoteMinutes(options.quote),
                            "Quote valid for # minutes. Deducted from the withdrawal.",
                            "Quote valid for # minutes. Deducted from the withdrawal.",
                          )
                        : plural(
                            quoteMinutes(options.quote),
                            "Quote valid for # minutes. Paid as a private fee note.",
                            "Quote valid for # minutes. Paid as a private fee note.",
                          )}
                </span>
              </div>
            </div>
          )}
          {options.quote &&
            !overLimit &&
            !automatic &&
            selected.transactions > 1 && (
              <p className="fine-print">
                {plural(
                  selected.transactions,
                  "The fee is charged for each of the {count} transaction. A changed fee requires your review.",
                  "The fee is charged for each of the {count} transactions. A changed fee requires your review.",
                  { count: selected.transactions },
                )}
              </p>
            )}
          <RelayFeeDetails quote={options.quote} />
          {!options.quote && (
            <p className="fine-print">
              {t("Get and review a fee quote before confirming.")}
            </p>
          )}
          {!onQuoteState && (
            <RelayQuoteFeedback state={quoteState} relayerOnly={relayerOnly} />
          )}
        </div>
      ) : (
        <p className="batch-explanation">
          {t(
            "Choose My wallet or ZK Intent Service before generating a proof. Proof generation stays on this device in both cases.",
          )}
        </p>
      )}
      {!relayAvailable && (
        <p className="fine-print">
          {t("No intent service is configured for this deployment.")}
        </p>
      )}
    </section>
  );
}
