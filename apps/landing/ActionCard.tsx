import { useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ArrowDownUp } from "lucide-react";
import {
  ActionCard,
  ACTION_LABELS,
  ACTIONS,
  type AccountAction,
  type CardAction,
} from "../shared/ActionCard";
import { actionIntentHash } from "../shared/action-intent";
import {
  isSealAddressText,
  MAX_PAYMENT_ADDRESS_TEXT_LENGTH,
} from "../../seal-pool/packages/sdk/src/paymentAddressFormat";
import { TokenSelect } from "../web/src/components/TokenSelect";
import { TokenBadge } from "../web/src/components/TokenBadge";
import type { TokenSymbol } from "../web/src/assets";
import { ASSETS as ASSET_DETAILS } from "../web/src/assets";
import { illustrations } from "../shared/illustrations";
import { estimatedOutput, useLandingPrices } from "./market-prices";
import { en, say, t } from "../shared/i18n/core";
import { inLanguage } from "./language";
import "./action-card.css";

const ASSETS: TokenSymbol[] = ["USDC", "USDT", "WETH", "DAI", "WBTC"];
/** The landing card offers every account action except receiving, which needs an account. */
type LandingAction = Exclude<CardAction, "receive">;
const descriptions: Record<LandingAction, string> = {
  deposit: en("Add assets to your private savings."),
  withdraw: en("Move savings back to your wallet."),
  send: en("Send to a SEAL payment address."),
  swap: en("Exchange assets in your private account."),
};
const number = (value: number) =>
  value.toLocaleString("en-US", { maximumSignificantDigits: 7 });
const amountInput = (value: string) => {
  const normalized = value.replace(/,/g, ".");
  return /^\d{0,18}(\.\d{0,18})?$/.test(normalized) ? normalized : undefined;
};
type Draft = {
  asset: TokenSymbol;
  amount: string;
  recipient: string;
  destination: TokenSymbol;
};

function AmountCard({
  name,
  label,
  amount,
  asset,
  onAmount,
  onAsset,
  options = ASSETS,
  output,
  compact = false,
}: {
  /** For the element id: the same in every language. */
  name: string;
  label: string;
  amount: string;
  asset: TokenSymbol;
  onAmount?: (amount: string) => void;
  onAsset?: (asset: TokenSymbol) => void;
  options?: readonly TokenSymbol[];
  output?: string;
  compact?: boolean;
}) {
  const id = `landing-${name}`;
  const fixedAsset = (
    <span className="landing-fixed-asset">
      <TokenBadge symbol={asset} small />
      {asset}
    </span>
  );
  return (
    <div
      className={`landing-amount-card${compact ? " landing-amount-compact" : ""}`}
    >
      <div className="landing-amount-label">
        <label htmlFor={id}>{label}</label>
        {compact && !onAsset && fixedAsset}
      </div>
      <div className="landing-amount-row">
        <div
          className="landing-amount-value"
          style={
            {
              "--digits": Math.max(1, (output ?? amount).length),
            } as CSSProperties
          }
        >
          {onAmount ? (
            <input
              id={id}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              value={amount}
              onChange={(event) => {
                const value = amountInput(event.target.value);
                if (value !== undefined) onAmount(value);
              }}
            />
          ) : (
            <output id={id} className="landing-estimate" aria-label={label}>
              {output ?? "—"}
            </output>
          )}
        </div>
        {onAsset ? (
          <TokenSelect
            label={t("{label} asset", { label })}
            value={asset}
            options={options}
            onChange={onAsset}
          />
        ) : (
          !compact && fixedAsset
        )}
      </div>
    </div>
  );
}

function LandingActionCard({
  appOrigin,
  initialAmount = "",
}: {
  appOrigin: string;
  initialAmount?: string;
}) {
  const [action, setAction] = useState<LandingAction>("deposit");
  const [drafts, setDrafts] = useState<Partial<Record<AccountAction, Draft>>>({
    deposit: {
      asset: "USDC",
      amount: initialAmount,
      recipient: "",
      destination: "WETH",
    },
  });
  const [error, setError] = useState("");
  const draft = drafts[action] || {
    asset: "USDC",
    amount: "",
    recipient: "",
    destination: "WETH",
  };
  const update = (next: Partial<Draft>) => {
    setDrafts({ ...drafts, [action]: { ...draft, ...next } });
    setError("");
  };
  const chooseAction = (next: LandingAction) => {
    setAction(next);
    setError("");
  };
  const { prices, loading } = useLandingPrices(action === "swap");
  const swapOutput = estimatedOutput(
    prices,
    draft.asset,
    draft.destination,
    draft.amount,
  );
  const target = inLanguage(new URL("/", appOrigin));
  target.hash = actionIntentHash({
    action,
    asset: draft.asset,
    amount: draft.amount,
    ...(action === "send" ? { recipient: draft.recipient.trim() } : {}),
    ...(action === "swap" ? { destination: draft.destination } : {}),
  });
  const submit = () => {
    const amount = draft.amount;
    if (!amount || !(Number(amount) > 0)) {
      setError(en("Enter an amount greater than zero."));
      return;
    }
    const symbol = draft.asset;
    if ((amount.split(".")[1]?.length ?? 0) > ASSET_DETAILS[symbol].decimals) {
      setError(
        en`${symbol} supports up to ${ASSET_DETAILS[symbol].decimals} decimal places.`,
      );
      return;
    }
    if (action === "send" && !isSealAddressText(draft.recipient.trim())) {
      setError(en("Enter the recipient’s SEAL address. It starts with SEAL_."));
      return;
    }
    window.open(target.href, "_blank", "noopener,noreferrer");
  };
  return (
    <ActionCard
      actions={ACTIONS}
      value={action}
      onChange={chooseAction}
      className="landing-action-card"
      animateHeight
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="landing-action-heading">
          <div>
            <h2>{say(ACTION_LABELS[action])}</h2>
            <p>{say(descriptions[action])}</p>
          </div>
          <img src={illustrations.savings} width="64" height="64" alt="" />
        </div>
        <AmountCard
          name={action === "swap" ? "you-pay" : "amount"}
          label={action === "swap" ? t("You pay") : t("Amount")}
          amount={draft.amount}
          asset={draft.asset}
          onAmount={(amount) => update({ amount })}
          onAsset={(asset) =>
            update({
              asset,
              destination:
                draft.destination === asset ? draft.asset : draft.destination,
            })
          }
        />
        {action === "swap" ? (
          <>
            <div className="landing-swap-divider">
              <button
                type="button"
                aria-label={t("Reverse swap assets")}
                onClick={() =>
                  update({
                    asset: draft.destination,
                    destination: draft.asset,
                    amount: "",
                  })
                }
              >
                <ArrowDownUp size={16} />
              </button>
            </div>
            <AmountCard
              name="you-receive"
              label={t("You receive")}
              amount=""
              output={
                swapOutput === undefined ? "—" : `≈ ${number(swapOutput)}`
              }
              asset={draft.destination}
              options={ASSETS.filter((asset) => asset !== draft.asset)}
              onAsset={(destination) => update({ destination })}
            />
            <p
              className="landing-price-note"
              role="status"
              title={t(
                "Indicative Binance spot prices. WETH uses ETH and WBTC uses its own market; the app obtains a fresh executable quote.",
              )}
            >
              {loading && !prices
                ? t("Loading market estimate…")
                : swapOutput !== undefined
                  ? t(
                      "Binance reference estimate · excludes fees and slippage.",
                    )
                  : Number(draft.amount) > 0
                    ? t("Estimate unavailable. Get a fresh quote in the app.")
                    : t("Enter an amount for a market estimate.")}
            </p>
          </>
        ) : action === "send" ? (
          <div className="landing-recipient">
            <label htmlFor="landing-recipient">
              {t("Recipient’s SEAL address")}
            </label>
            <textarea
              id="landing-recipient"
              rows={2}
              autoComplete="off"
              spellCheck={false}
              maxLength={MAX_PAYMENT_ADDRESS_TEXT_LENGTH}
              value={draft.recipient}
              placeholder="SEAL_…"
              onChange={(event) => update({ recipient: event.target.value })}
            />
            <p>{t("Use a SEAL payment address for private transfers.")}</p>
          </div>
        ) : (
          <div className="landing-action-destination">
            <span>{action === "withdraw" ? t("From") : t("Into")}</span>
            <strong>{t("Your private savings")}</strong>
          </div>
        )}
        {error && (
          <p className="landing-action-error" role="alert">
            {say(error)}
          </p>
        )}
        <button type="submit" className="button landing-action-cta">
          {say(ACTION_LABELS[action])} <span aria-hidden="true">→</span>
        </button>
        <p className="landing-action-note">
          {t("Continue in the app to connect and confirm.")}
        </p>
      </form>
    </ActionCard>
  );
}
export function mountActionCard(element: HTMLElement, appOrigin: string) {
  const input = element.querySelector<HTMLInputElement>("#landing-amount");
  const initialAmount = amountInput(input?.value ?? "") ?? "";
  const focused = input === document.activeElement;
  const selection = [input?.selectionStart ?? 0, input?.selectionEnd ?? 0];
  const root = createRoot(element);
  // Replace the matching initial HTML atomically, preserving any early typing.
  flushSync(() =>
    root.render(
      <LandingActionCard appOrigin={appOrigin} initialAmount={initialAmount} />,
    ),
  );
  if (focused) {
    const next = element.querySelector<HTMLInputElement>("#landing-amount");
    next?.focus({ preventScroll: true });
    next?.setSelectionRange(selection[0], selection[1]);
  }
  return () => root.unmount();
}
