import { say, t } from "../../../../shared/i18n/core";
import { formatSwapAmount } from "../../swap-amount";
import type { TokenSymbol } from "../../types";
import "../receive-addresses.css";

export interface PrivateQuoteMaker {
  name: string;
  improvementBps: number;
}

export interface DemoQuotes {
  list: readonly { maker: PrivateQuoteMaker; assetsOut: bigint }[];
  picked: string;
}

export function DemoQuotePicker({
  offers,
  pick,
  destination,
  destinationDecimals,
  disabled,
}: {
  offers: DemoQuotes;
  pick: (maker: string) => void;
  destination: TokenSymbol;
  destinationDecimals: number;
  disabled: boolean;
}) {
  return (
    <fieldset className="send-choice private-quote-list">
      <legend>{t("Quotes")}</legend>
      {offers.list.map((offer, index) => (
        <label key={offer.maker.name}>
          <input
            type="radio"
            name="private-quote"
            checked={offers.picked === offer.maker.name}
            onChange={() => pick(offer.maker.name)}
            disabled={disabled}
          />
          <span>
            <strong>
              {say(offer.maker.name)}
              {index === 0 ? ` · ${t("Best")}` : ""}
            </strong>
            <small>
              {formatSwapAmount(
                offer.assetsOut,
                destinationDecimals,
                destination,
                "nearest",
              )}{" "}
              {destination} ·{" "}
              {t("{bps}% over the market swap", {
                bps: (offer.maker.improvementBps / 100).toFixed(2),
              })}
            </small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
