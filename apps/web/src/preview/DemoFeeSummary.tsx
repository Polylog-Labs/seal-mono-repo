import { dateLocale, t } from "../../../shared/i18n/core";
import { useContext } from "react";
import { DemoProvingContext } from "./use-demo-proving";
import { DemoSubmissionChoice } from "./DemoSubmissionChoice";
import { actionBenchmark } from "../../../shared/action-gas";
import { usePublicGas } from "../public-gas";
import { YieldFeeRecovery } from "../components/YieldFeeRecovery";
import { SwapDetail } from "../components/SwapDetail";
import { money } from "../math";
import {
  DEMO_USD_PRICES,
  demoLabel,
  type DemoTokenSymbol,
  demoValue,
} from "./markets";
import { ASSETS } from "../assets";
import { formatTokenNumber } from "../token-amount";

/**
 * A deposit the intent service sends, as the live relayer quotes it: its gas at the current
 * Ethereum price, in the deposited asset, is the fee if gas holds (`expected`); the owner signs a
 * cap of 1.5 times that (the live app accepts up to twice). The fee comes out of the deposit.
 */
export function useSandboxDepositFee(
  chainId: number,
  token: DemoTokenSymbol,
  amount: bigint | undefined,
) {
  const { gas, ethUsd } = usePublicGas(chainId);
  const benchmark = actionBenchmark(chainId, "deposit", token);
  const network = benchmark && gas?.costs[benchmark.id];
  if (!network || amount === undefined || amount <= 0n) return undefined;
  // The sandbox's fixed ETH price stands in while the live one is unavailable.
  const usd =
    (Number(network.totalWei) / 1e18) *
    (ethUsd ?? Number(DEMO_USD_PRICES.WETH));
  const units =
    (usd / Number(DEMO_USD_PRICES[token])) * 10 ** ASSETS[token].decimals;
  const expected = BigInt(Math.max(1, Math.ceil(units)));
  const cap = (expected * 3n) / 2n;
  return { expected, cap, credited: amount - cap };
}

export function DemoFeeSummary({
  chainId,
  action,
  principal,
  token,
  sourceToken,
  apr,
  feeUsd = 0,
  compact = false,
  earning = true,
}: {
  chainId: number;
  action: "deposit" | "swap" | "transfer" | "withdraw" | "claim" | "reclaim";
  principal?: bigint;
  token: DemoTokenSymbol;
  sourceToken?: DemoTokenSymbol;
  apr?: number;
  feeUsd?: number;
  /** One network-cost row, for a review beside the swap ticket. */
  compact?: boolean;
  /** Whether the received asset earns yield; plain assets have no recovery estimate. */
  earning?: boolean;
}) {
  const proving = useContext(DemoProvingContext);
  const { gas, ethUsd, loading, stale } = usePublicGas(chainId);
  const sponsored = useSandboxDepositFee(
    chainId,
    token,
    action === "deposit" && proving?.method === "relayer"
      ? principal
      : undefined,
  );
  const benchmark = actionBenchmark(
    chainId,
    action,
    sourceToken ?? token,
    action === "swap" ? token : undefined,
  );
  const approval =
    action === "deposit"
      ? actionBenchmark(chainId, "approval", token)
      : undefined;
  // The hash-based pool does not publish a swap gas budget. A live
  // gas price alone cannot tell us the fee or the yield recovery time.
  const supported = Boolean(benchmark && (action !== "deposit" || approval));
  const network = benchmark && gas?.costs[benchmark.id];
  const approvalCost = approval && gas?.costs[approval.id];
  const total =
    network && (action !== "deposit" || approvalCost)
      ? BigInt(network.totalWei) + BigInt(approvalCost?.totalWei ?? 0)
      : undefined;
  const eth = total === undefined ? undefined : Number(total) / 1e18;
  const cost =
    eth !== undefined && ethUsd !== undefined ? eth * ethUsd : undefined;
  return (
    <section
      className="demo-fee-summary"
      aria-label={t("Estimated network costs")}
    >
      {proving && <DemoSubmissionChoice proving={proving} />}
      {sponsored && (
        <dl
          className="swap-summary sponsored-deposit-terms"
          aria-label={t("Deposit terms")}
        >
          <SwapDetail label={t("Intent service fee")}>
            {sponsored.cap === sponsored.expected
              ? t("Up to {fee}", { fee: demoLabel(sponsored.cap, token) })
              : t("About {fee} · up to {cap} if gas rises", {
                  fee: demoLabel(sponsored.expected, token),
                  cap: demoLabel(sponsored.cap, token),
                })}
          </SwapDetail>
          <SwapDetail label={t("You receive")} emphasis>
            {sponsored.credited > 0n
              ? t("At least {amount}", {
                  amount: demoLabel(sponsored.credited, token),
                })
              : t("Less than the fee")}
          </SwapDetail>
          <SwapDetail label={t("Network gas")}>
            {t("Paid by the intent service")}
          </SwapDetail>
        </dl>
      )}
      {compact || !supported ? (
        <dl className="swap-summary network-cost-row">
          <SwapDetail label={t("Network cost")}>
            {!supported
              ? t("Unavailable for this action")
              : eth === undefined
                ? loading
                  ? t("Loading gas price…")
                  : t("Gas price unavailable")
                : `${cost !== undefined ? `≈ ${money(cost)}` : `${formatTokenNumber(eth, "ETH", "up")} ETH`}${proving?.method === "relayer" ? ` · ${t("service pays")}` : ""}`}
          </SwapDetail>
        </dl>
      ) : (
        <div className="relay-quote">
          <div className="relay-quote-heading">
            <strong>{t("Network costs")}</strong>
            <span className="tag">
              {stale ? t("Saved gas price") : t("Planning estimate")}
            </span>
          </div>
          <dl className="swap-summary">
            <SwapDetail label={t("Network")}>
              {chainId === 8453 ? "Base" : "Ethereum"}
            </SwapDetail>
            <SwapDetail
              label={
                action === "deposit" ? t("Gas + token approval") : t("Gas")
              }
            >
              {eth === undefined ? (
                loading ? (
                  t("Loading gas price…")
                ) : (
                  t("Gas price unavailable")
                )
              ) : (
                <>
                  {eth.toLocaleString("en-US", { maximumSignificantDigits: 5 })}{" "}
                  {"ETH"}
                  {cost !== undefined && <small>≈ {money(cost)}</small>}
                </>
              )}
            </SwapDetail>
          </dl>
          {network && chainId === 8453 && (
            <p className="fine-print">
              {t(
                "Includes Base execution, L1 data and operator fees. L1 data uses the oracle’s transaction-size upper bound.",
              )}
            </p>
          )}
          <p className="fine-print">
            {proving?.method === "relayer" &&
              `${t("The intent service pays gas.")} `}
            {gas
              ? t("{gwei} gwei · updated {time}.", {
                  gwei: (Number(gas.gasPriceWei) / 1e9).toLocaleString(
                    "en-US",
                    { maximumSignificantDigits: 5 },
                  ),
                  time: new Date(gas.fetchedAt).toLocaleTimeString(
                    dateLocale(),
                  ),
                })
              : t("Waiting for current gas pricing.")}{" "}
            {t(
              "Planning estimate. Final fees vary; demo funds are unaffected.",
            )}
          </p>
        </div>
      )}
      {supported &&
        principal !== undefined &&
        earning &&
        (action === "deposit" || action === "swap") && (
          <YieldFeeRecovery
            principalUsd={demoValue(principal, token)}
            costUsd={cost === undefined ? undefined : cost + feeUsd}
            apr={apr}
          />
        )}
      {supported &&
        principal === undefined &&
        earning &&
        (action === "deposit" || action === "swap") && (
          <p className="fine-print">
            {t(
              "Enter an amount to estimate how long yield could take to cover fees.",
            )}
          </p>
        )}
    </section>
  );
}
