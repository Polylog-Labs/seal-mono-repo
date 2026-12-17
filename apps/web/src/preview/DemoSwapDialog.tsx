import { en, say, t } from "../../../shared/i18n/core";
import type { AccountAction } from "../../../shared/ActionCard";
import { ModalPanels } from "../components/ModalPanels";
import type { SwapDraft } from "../components/SwapPage";
import { networkName } from "../network";
import type { Config } from "../types";
import { formatSwapAmount, maxPoolSwapAmount } from "../swap-amount";
import type { AmountRounding } from "../token-amount";
import { useEffect, useRef, useState } from "react";
import { decodeSwapPath, swapMinimumReceived } from "../quote";
import type { SandboxSwapQuote } from "./swap-quote-types";
import {
  DEFAULT_SLIPPAGE,
  parseSlippageBps,
  SWAP_QUOTE_DEBOUNCE_MS,
} from "../slippage";
import {
  SlippageSettings,
  SwapSlippageDetails,
} from "../components/SwapSlippage";
import { quoteSandboxSwap } from "./swap-quote";
import { useSwapRefresh } from "../use-swap-refresh";
import { useUsdPrices } from "../prices";
import { ArrowRight } from "lucide-react";
import { Modal } from "../components/Modal";
import { DemoProofStatus } from "./DemoProofStatus";
import type { DemoProving } from "./use-demo-proving";
import { demoAmount, type DemoOperation, type DemoState } from "./demo";
import { demoSwapFees, demoValue, type DemoTokenSymbol } from "./markets";
import { ASSETS } from "../assets";
import * as utils from "ethers";
import { money, units, normalizeAmountInput } from "../math";
import {
  SwapAmountCards,
  SwapDetail,
  SwapPrivacyNote,
  SwapQuoteRefresh,
} from "../components/SwapForm";
import { FinancialValue } from "../components/FinancialValue";
import { DemoFeeSummary } from "./DemoFeeSummary";
import { TransactionSuccess } from "../components/TransactionSuccess";

const demoLabel = (
  value: bigint,
  symbol: DemoTokenSymbol,
  rounding: AmountRounding,
) =>
  `${formatSwapAmount(value, ASSETS[symbol].decimals, symbol, rounding)} ${symbol}`;

export function DemoSwapDialog({
  active = true,
  initialDestination,
  initialDraft,
  onAction,
  previousHeight,
  onDraftChange,
  account,
  config,
  chainId,
  tokens,
  proving,
  operate,
  close,
  rateText,
  rate,
}: {
  account: DemoState;
  /** False while another page is open; the panel waits on the swap page. */
  active?: boolean;
  initialDraft?: SwapDraft;
  onAction?: (action: AccountAction, dialog?: HTMLDivElement) => void;
  previousHeight?: number;
  onDraftChange?: (draft: SwapDraft) => void;
  initialDestination?: DemoTokenSymbol;
  config: Config;
  chainId: number;
  tokens: DemoTokenSymbol[];
  proving: DemoProving;
  operate: (operation: DemoOperation) => Promise<boolean>;
  close: () => void;
  rateText: (symbol: DemoTokenSymbol) => string;
  rate: (symbol: DemoTokenSymbol) => number | undefined;
}) {
  const [source, setSource] = useState<DemoTokenSymbol>(
    initialDraft?.source ?? (initialDestination === "USDC" ? "WETH" : "USDC"),
  );
  const [destination, setDestination] = useState<DemoTokenSymbol | undefined>(
    initialDraft?.destination ?? initialDestination,
  );
  const [amount, setAmount] = useState(initialDraft?.amount ?? "");
  // Opened from the swap ticket: the amounts are already on the page.
  const fromTicket = Boolean(initialDraft?.amount);
  const [slippageInput, setSlippageInput] = useState(
    () => initialDraft?.slippage ?? DEFAULT_SLIPPAGE,
  );
  const { prices } = useUsdPrices(true, config);
  const slippage = parseSlippageBps(slippageInput);
  const [marketQuote, setMarketQuote] = useState<SandboxSwapQuote>();
  const [quotedFields, setQuotedFields] = useState("");
  const [quoting, setQuoting] = useState(false);
  const [now, setNow] = useState(Date.now());
  const pending = useRef<AbortController | undefined>(undefined);
  const [stage, setStage] = useState<
    "edit" | "review" | "proving" | "complete"
  >("edit");
  const [error, setError] = useState("");
  const destinations = tokens.filter((token) => token !== source);
  const to = destinations.includes(destination!)
    ? destination!
    : destinations[0];
  let input: bigint | undefined;
  try {
    input = demoAmount(amount, source);
  } catch {
    /* Incomplete input. */
  }
  useEffect(() => {
    onDraftChange?.({
      source,
      destination: to,
      amount,
      slippage: slippageInput,
    });
  }, [source, to, amount, slippageInput, onDraftChange]);
  const fields = `${source}:${to}:${amount}:${slippageInput}`;
  const market = quotedFields === fields ? marketQuote : undefined;
  const isEstimate = market?.source === "demo-estimate";
  const fees = demoSwapFees(source, to, input ?? 0n, config);
  const quote = market ? { ...fees, received: market.assetsOut } : undefined;
  const secondsLeft = market
    ? Math.max(0, Number(market.expiresAt) - Math.floor(now / 1000))
    : 0;
  const canQuote = Boolean(input && slippage !== undefined);
  const refreshIn = useSwapRefresh(
    canQuote &&
      !proving.running &&
      (stage === "edit" || stage === "review") &&
      Boolean(market || error),
    quoting,
    () => void getQuote(),
  );
  const valid = Boolean(
    canQuote &&
      quote &&
      quote.received > 0n &&
      secondsLeft > 0 &&
      fees.debit <= account.balances[source],
  );
  useEffect(() => {
    if (proving.running || stage === "complete") return;
    pending.current?.abort();
    setMarketQuote(undefined);
    setQuoting(canQuote);
    setError("");
    setStage("edit");
    const timer = canQuote
      ? setTimeout(() => void getQuote(), SWAP_QUOTE_DEBOUNCE_MS)
      : undefined;
    return () => {
      clearTimeout(timer);
      pending.current?.abort();
    };
  }, [fields, config, canQuote]);
  useEffect(() => {
    if (!marketQuote) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [marketQuote]);
  async function getQuote() {
    if (
      !canQuote ||
      !input ||
      slippage === undefined ||
      proving.running ||
      stage === "proving" ||
      stage === "complete"
    )
      return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setQuoting(true);
    setError("");
    try {
      const market = await quoteSandboxSwap(
        config,
        source,
        to,
        input,
        slippage,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      // A maker's private quote pays its margin over the market swap.
      const maker = initialDraft?.maker;
      const assetsOut = maker
        ? (market.assetsOut * BigInt(10_000 + maker.improvementBps)) / 10_000n
        : market.assetsOut;
      const result = maker
        ? {
            ...market,
            assetsOut,
            minAssetsOut: swapMinimumReceived(assetsOut, slippage),
          }
        : market;
      setQuotedFields(fields);
      setMarketQuote(result);
      setNow(Date.now());
      setStage("review");
    } catch (cause) {
      if (!controller.signal.aborted) {
        setMarketQuote(undefined);
        setError(
          cause instanceof Error
            ? cause.message
            : en("Live quote unavailable. Try again."),
        );
      }
    } finally {
      if (!controller.signal.aborted) setQuoting(false);
    }
  }
  async function confirm() {
    if (!valid || !input || !market || proving.running || quoting) return;
    if (Number(market.expiresAt) <= Date.now() / 1000) {
      setNow(Date.now());
      return;
    }
    setStage("proving");
    setError("");
    try {
      setStage(
        (await operate({
          kind: "swap",
          token: source,
          to,
          amount: input,
          quote: market,
          fromEarning: initialDraft?.sourceEarning,
          toEarning: initialDraft?.destinationEarning,
        }))
          ? "complete"
          : "review",
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : en("Swap could not complete."),
      );
      setStage("review");
    }
  }
  const changeSource = (symbol: DemoTokenSymbol) => {
    setSource(symbol);
    setDestination(undefined);
    setAmount("");
    setError("");
  };
  return (
    <Modal
      actions={
        onAction && !fromTicket
          ? { value: "swap", onChange: onAction, disabled: stage !== "edit" }
          : undefined
      }
      active={active}
      pointerHighlight={stage === "edit" || stage === "review"}
      title={fromTicket ? t("Review swap") : t("Private swap")}
      subtitle={
        stage === "complete"
          ? undefined
          : fromTicket
            ? undefined
            : t("Change assets. Stay in your private account.")
      }
      close={close}
      fitContent={stage !== "complete"}
      previousHeight={previousHeight}
      compact
      stable
      className={`swap-dialog demo-swap-dialog transaction-modal ${fromTicket ? "swap-from-ticket" : ""} ${stage === "complete" ? "transaction-complete" : ""}`}
    >
      <div className="action-review-form">
        {stage === "complete" ? (
          <TransactionSuccess
            description={t("Added to your private demo balance.")}
            title={t("Demo swap complete")}
            amountLabel={t("Received")}
            amount={demoLabel(quote!.received, to, "nearest")}
            proof={proving.proof}
            close={close}
          />
        ) : stage === "proving" ? (
          <DemoProofStatus proving={proving} />
        ) : null}
        <ModalPanels
          className="transaction-body"
          hidden={stage === "proving" || stage === "complete"}
        >
          <section className="action-fields">
            <div className="swap-toolbar">
              <span className="swap-network">
                <span />
                {chainId === 8453 ? "Base" : "Ethereum"}
              </span>
            </div>
            <SwapAmountCards
              network={networkName(config)}
              source={source}
              destination={to}
              sources={tokens}
              destinations={destinations}
              amount={amount}
              amountLabel={t("You swap")}
              onAmount={(value) => setAmount(normalizeAmountInput(value))}
              onSource={(symbol) => changeSource(symbol as DemoTokenSymbol)}
              onDestination={(symbol) =>
                setDestination(symbol as DemoTokenSymbol)
              }
              onReverse={() => {
                setSource(to);
                setDestination(source);
                setAmount("");
              }}
              onMax={
                account.balances[source] > 1n
                  ? () =>
                      setAmount(
                        utils.formatUnits(
                          maxPoolSwapAmount(
                            account.balances[source],
                            demoSwapFees(source, to, 0n, config).bps,
                          ),
                          ASSETS[source].decimals,
                        ),
                      )
                  : undefined
              }
              balance={demoLabel(account.balances[source], source, "down")}
              output={
                quote
                  ? formatSwapAmount(
                      quote.received,
                      ASSETS[to].decimals,
                      to,
                      "nearest",
                    )
                  : undefined
              }
              outputLoading={quoting && !quote}
              inputUsd={
                input && prices[source]
                  ? money(
                      units(input, ASSETS[source].decimals) *
                        prices[source]!.usd,
                    )
                  : undefined
              }
              outputUsd={
                quote && prices[to]
                  ? money(
                      units(quote.received, ASSETS[to].decimals) *
                        prices[to]!.usd,
                    )
                  : undefined
              }
              totalDebit={quote ? demoLabel(fees.debit, source, "up") : "—"}
              outputNote={
                <FinancialValue loading={rateText(to) === "Loading…"}>
                  {t("Receive asset yield: {rate}", {
                    rate: say(rateText(to)),
                  })}
                </FinancialValue>
              }
              disabled={proving.running}
            />
            <div className="swap-route-line">
              <span>
                {initialDraft?.maker
                  ? t("Private quote · {maker}", {
                      maker: say(initialDraft.maker.name),
                    })
                  : isEstimate
                    ? t("Demo estimate · Example prices")
                    : t("Uniswap V3 · Live market quote")}
              </span>
              <SwapQuoteRefresh
                seconds={refreshIn}
                refreshing={quoting}
                disabled={!canQuote || quoting || proving.running}
                refresh={() => void getQuote()}
              />
              {market && !secondsLeft && <span>{t("Quote expired")}</span>}
            </div>
            {/* Slippage was set on the ticket; the details below show it. */}
            {!fromTicket && (
              <SlippageSettings
                value={slippageInput}
                onChange={setSlippageInput}
                disabled={proving.running}
              />
            )}
          </section>
          <aside className="action-review" aria-label={t("Transaction review")}>
            <section
              className="relay-quote swap-review"
              aria-label={t("Swap details")}
            >
              <div className="relay-quote-heading">
                <strong>{t("Swap details")}</strong>
                <span className="tag">
                  {quoting
                    ? t("Quoting…")
                    : initialDraft?.maker
                      ? t("Private quote")
                      : isEstimate
                        ? t("Demo estimate")
                        : t("Live market quote")}
                </span>
              </div>
              <dl className="swap-summary">
                <SwapDetail
                  label={t("SEAL swap fee · {percent}%", {
                    percent: fees.bps / 100,
                  })}
                >
                  {input
                    ? demoLabel(fees.fee, source, "up")
                    : t("{percent}% of swap amount", {
                        percent: fees.bps / 100,
                      })}
                </SwapDetail>
                <SwapDetail label={t("Total private balance debited")} emphasis>
                  {input ? demoLabel(fees.debit, source, "up") : "—"}
                </SwapDetail>
                <SwapDetail label={t("Expected received")} emphasis>
                  {quote ? demoLabel(quote.received, to, "nearest") : "—"}
                </SwapDetail>
                <SwapDetail label={t("DEX fee · Included in quote")}>
                  {market
                    ? `${((1 - decodeSwapPath(market.path!).reduce((retained, hop) => retained * (1 - hop.fee / 1_000_000), 1)) * 100).toLocaleString("en-US", { maximumFractionDigits: 4 })}%`
                    : t("Quoted with route")}
                </SwapDetail>
                <SwapSlippageDetails
                  quote={market}
                  priceImpactLabel={
                    isEstimate
                      ? t("Example price impact")
                      : t("Estimated price impact")
                  }
                  loading={quoting && !market}
                  slippageBps={slippage}
                  emphasizeMinimum
                  format={(value) => demoLabel(value, to, "down")}
                />
              </dl>
            </section>
            <DemoFeeSummary
              chainId={chainId}
              action="swap"
              principal={quote?.received}
              token={to}
              sourceToken={source}
              apr={rate(to)}
              feeUsd={quote ? demoValue(quote.fee, source) : 0}
              compact={fromTicket}
              earning={initialDraft?.destinationEarning !== false}
            />
          </aside>
        </ModalPanels>
        {(stage === "edit" || stage === "review") && (
          <footer className="action-feedback">
            {isEstimate && (
              <p className="fine-print" role="status">
                {t(
                  "Live quote unavailable. Using example prices and 0.5% price impact.",
                )}
              </p>
            )}
            {input && fees.debit > account.balances[source] && (
              <p className="form-error" role="alert">
                {t("Your demo balance must cover the amount and swap fee.")}
              </p>
            )}
            {(error || proving.error) && (
              <p className="form-error" role="alert">
                {say(error || proving.error)}{" "}
                {t("Your demo balance is unchanged.")}
              </p>
            )}
            {stage === "review" || stage === "edit" ? (
              <>
                <button
                  className="button primary swap-submit"
                  disabled={!valid || quoting}
                  onClick={() => void confirm()}
                >
                  {quoting ? t("Finding your quote…") : t("Confirm demo swap")}{" "}
                  <ArrowRight size={18} />
                </button>
                {(market || error) && !fromTicket && (
                  <button
                    className="text-button"
                    disabled={quoting}
                    onClick={() => void getQuote()}
                  >
                    {t("Refresh quote")}
                  </button>
                )}
              </>
            ) : null}
            {!fromTicket && <SwapPrivacyNote />}
          </footer>
        )}
      </div>
    </Modal>
  );
}
