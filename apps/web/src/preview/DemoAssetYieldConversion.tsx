import { say, t } from "../../../shared/i18n/core";
import { useState } from "react";
import { formatUnits, parseUnits } from "ethers";
import { AssetYieldEntry, yieldActionTitle } from "../components/AssetYield";
import { ActionReview } from "../components/FundsReview";
import { Modal } from "../components/Modal";
import type { TokenSymbol } from "../types";
import { DemoSubmissionChoice } from "./DemoSubmissionChoice";
import { DemoProofStatus } from "./DemoProofStatus";
import type { DemoProving } from "./use-demo-proving";

export function DemoAssetYieldConversion({
  symbol,
  decimals,
  earn,
  balance,
  hidden,
  proving,
  close,
  confirm,
  initialAmount = "",
}: {
  symbol: TokenSymbol;
  decimals: number;
  earn: boolean;
  balance: bigint;
  hidden: boolean;
  proving: DemoProving;
  close: () => void;
  confirm: (value: bigint) => void;
  /** Prefilled when opened from an "Earn yield" nudge. */
  initialAmount?: string;
}) {
  const [amount, setAmount] = useState(initialAmount);
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const title = say(yieldActionTitle(earn));
  return (
    <Modal
      compact
      fitContent

      title={review ? t("Review · {title}", { title }) : title}
      // A review's ✕ closes just the review, back to the amount, as the app's does.
      close={
        review && !proving.running
          ? () => {
              setError("");
              proving.cancel();
              setReview(false);
            }
          : close
      }
      className="account-dialog transaction-modal asset-yield-transaction"
    >
      {review ? (
        <>
          <ActionReview
            review={{
              title,
              symbol,
              amount: `${amount} ${symbol}`,
              details: [
                {
                  label: t("From"),
                  value: earn ? t("Private balance") : "Aave",
                },
                {
                  label: t("To"),
                  value: earn ? "Aave" : t("Private balance"),
                },
              ],
              terms: [
                { label: t("You receive"), value: `${amount} ${symbol}` },
                {
                  label: t("Submit with"),
                  value:
                    proving.method === "relayer"
                      ? t("ZK Intent Service")
                      : t("Wallet"),
                },
              ],
              note: t("This conversion updates your sandbox balance."),
              summaryTitle: t("Conversion terms"),
              network: t("Sandbox"),
              confirmLabel: t("Generate conversion proof"),
            }}
            busy={proving.running}
            progress={
              proving.running ? (
                <DemoProofStatus proving={proving} />
              ) : undefined
            }
            confirm={async () => {
              setError("");
              try {
                const value = parseUnits(amount, decimals);
                if (
                  await proving.run({
                    kind: "convert",
                    token: symbol,
                    amount: value,
                  })
                )
                  confirm(value);
              } catch (failure) {
                setError(
                  failure instanceof Error ? failure.message : String(failure),
                );
              }
            }}
          />
          {(error || (!proving.running && proving.error)) && (
            <p className="asset-yield-content fine-print" role="alert">
              {say(error || proving.error)}
            </p>
          )}
        </>
      ) : (
        <AssetYieldEntry
          symbol={symbol}
          decimals={decimals}
          earn={earn}
          balance={balance}
          amount={amount}
          setAmount={setAmount}
          max={() => setAmount(formatUnits(balance, decimals))}
          hidden={hidden}
          submit={() => setReview(true)}
        >
          <DemoSubmissionChoice proving={proving} />
        </AssetYieldEntry>
      )}
    </Modal>
  );
}
