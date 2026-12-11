import { useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { ReviewSteps } from "../components/ReviewSteps";
import { usePublicGas } from "../public-gas";
import { ASSETS } from "../assets";
import { Rich } from "../../../shared/i18n/Rich";
import { en, say, t } from "../../../shared/i18n/core";
import { DEMO_USD_PRICES, demoLabel, type DemoTokenSymbol } from "./markets";
import "../exchange-deposit.css";

/** What the live relayer's sweep of a deposit address costs, in gas (DepositFromExchange.tsx). */
const SWEEP_GAS = 273_795n;
/** The sandbox sends about this much, in dollars, or what the example wallet holds. */
const EXAMPLE_USD = 1_000;
const STEP_MS = 700;

/**
 * The sandbox's "Send to an address" deposit. A live account shows its own deposit address,
 * which any wallet or exchange can pay; the relayer sweeps what arrives into the private
 * balance for a capped fee. The sandbox has no such address (anything sent to one would be
 * lost), so it shows none and simulates a transfer from the example wallet instead.
 */
export function DemoDepositAddress({
  symbol,
  wallet,
  network,
  disabled = false,
  onSwept,
}: {
  symbol: DemoTokenSymbol;
  /** The example wallet's balance of `symbol`, in units. */
  wallet: bigint;
  network: string;
  disabled?: boolean;
  onSwept: (symbol: DemoTokenSymbol, amount: bigint, fee: bigint) => void;
}) {
  const { gas, ethUsd } = usePublicGas(1);
  const [step, setStep] = useState(-1);
  const [sent, setSent] = useState<{ amount: bigint; fee: bigint }>();
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => {
    setStep(-1);
    setSent(undefined);
  }, [symbol]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const price = Number(DEMO_USD_PRICES[symbol]);
  const example = BigInt(
    Math.round((EXAMPLE_USD / price) * 10 ** ASSETS[symbol].decimals),
  );
  const amount = example < wallet ? example : wallet;
  // The relayer's fee is its sweep's gas, in the asset; 0.1% while gas prices load.
  const fee = gas
    ? BigInt(
        Math.ceil(
          (((Number(SWEEP_GAS * BigInt(gas.gasPriceWei)) / 1e18) *
            (ethUsd ?? Number(DEMO_USD_PRICES.WETH))) /
            price) *
            10 ** ASSETS[symbol].decimals,
        ),
      )
    : amount / 1000n;
  const running = step >= 0 && step < 3;
  function simulate() {
    if (running || amount <= 0n) return;
    timers.current.forEach(clearTimeout);
    const charged = fee * 10n > amount ? amount / 10n : fee;
    setSent({ amount, fee: charged });
    setStep(0);
    timers.current = [1, 2, 3].map((next) =>
      setTimeout(() => {
        if (next === 3) onSwept(symbol, amount, charged);
        setStep(next);
      }, next * STEP_MS),
    );
  }
  const asset = symbol;
  return (
    <div className="exchange-deposit-address demo-deposit-address">
      <p className="exchange-deposit-label">
        <Rich
          text="Send <strong>{asset}</strong> on <strong>{network}</strong> to this address"
          values={{ asset, network: say(network) }}
          tags={{ strong: (text: string) => <strong>{text}</strong> }}
        />
      </p>
      <p className="fine-print">
        {t(
          "Your real account shows its own deposit address here, the same on every device. Any wallet or exchange can pay it, and the intent service sweeps what arrives into your private balance for a small fee.",
        )}
      </p>
      <code className="exchange-deposit-code demo-deposit-placeholder">
        {t("No address in the sandbox: nothing sent here could arrive.")}
      </code>
      <div className="exchange-deposit-controls">
        <button
          type="button"
          className="button primary full-width"
          disabled={disabled || running || amount <= 0n}
          onClick={simulate}
        >
          {amount > 0n
            ? t("Simulate receiving {amount}", {
                amount: demoLabel(amount, symbol),
              })
            : t("Your example wallet has no {asset}", { asset })}{" "}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
      {sent && (
        <div className="exchange-deposit-sweep">
          <h4>{t("Deposit progress")}</h4>
          <p className="visually-hidden" role="status">
            {step >= 3
              ? say(en("Sweep confirmed"))
              : step >= 1
                ? say(en("Sweep submitted"))
                : say(en("Transfer Detected"))}
          </p>
          <ReviewSteps
            active={step >= 3 ? 3 : step}
            steps={[
              {
                title: t("Transfer Detected"),
                detail: t("Received {amount}.", {
                  amount: demoLabel(sent.amount, symbol),
                }),
              },
              { title: step >= 2 ? t("Sweep submitted") : t("Relayer sweep") },
              {
                title:
                  step >= 3
                    ? t("Sweep confirmed")
                    : t("Waiting for confirmation"),
                detail:
                  step >= 3
                    ? t("{amount} credited · {fee} relay fee", {
                        amount: demoLabel(sent.amount - sent.fee, symbol),
                        fee: demoLabel(sent.fee, symbol),
                      })
                    : undefined,
              },
            ]}
          />
        </div>
      )}
    </div>
  );
}
