import { useId } from "react";
import { parsePaymentAddress } from "../files";
import { LINK_CAPS, linkExpiryError } from "../payment-links";
import { expiryInMinutes, type OrderExpiry } from "./OrderExpiryField";
import { ExpiryChips, type ExpiryOption } from "./trade/ExpiryChips";
import type { TokenSymbol } from "../assets";
import { en, say, t } from "../../../shared/i18n/core";
import "./receive-addresses.css";

export type SendKind = "refundable" | "direct";
export type SendMode = "address" | "link";

/**
 * Whether this recipient can receive a direct payment: every SEAL address can, as it carries the
 * precommitment a direct payment pays.
 */
export function takesDirect(recipient: string) {
  try {
    parsePaymentAddress(recipient);
    return true;
  } catch {
    return false;
  }
}

/** The payment type a send starts with: reclaimable, so a payment that never reaches its
 * recipient (a mistyped address, a delivery that fails) comes back. Direct is the more private
 * choice: the payer can never compute its nullifier, so they can't see when or how the recipient
 * spends it. A reclaimable payment's sender can. */
export const DEFAULT_SEND_KIND: SendKind = "refundable";

/**
 * How a send goes out: as a link, or to an address, directly when the owner
 * chose it and the address takes it. Reclaimable otherwise.
 */
export function sendMethod(
  mode: SendMode,
  kind: SendKind,
  recipient: string,
): "link" | SendKind {
  if (mode === "link") return "link";
  return kind === "direct" && takesDirect(recipient) ? "direct" : "refundable";
}

export const sendKindCopy = {
  refundable: {
    title: en("Reclaimable"),
    /** What the recipient must do: the plain difference between the two. */
    claim: en(
      "They claim it with a private proof, a few seconds on their device. You pay their claim fee.",
    ),
    body: en(
      "If they don’t claim it within 7 days, you can take it back. You see when and how they first spend it.",
    ),
  },
  direct: {
    title: en("Direct"),
    claim: en("They don’t need to make a proof."),
    body: en(
      "Final on arrival: nothing to claim, and you can’t take it back. You won’t see when they spend it. If it doesn’t reach them, send them its link from Transfers, or its file.",
    ),
  },
} as const;

/** A payment link's common lifetimes; Custom takes minutes, hours or days. */
const LINK_EXPIRY_OPTIONS: ExpiryOption[] = [
  { label: en("1 day"), value: { amount: "1", unit: "Days" } },
  { label: en("3 days"), value: { amount: "3", unit: "Days" } },
  { label: en("7 days"), value: { amount: "7", unit: "Days" } },
];

/**
 * How the money arrives: refundable or direct for an address that takes
 * both, or how long a payment link works.
 */
export function SendOptions({
  mode,
  recipient,
  kind,
  setKind,
  linkExpiry,
  setLinkExpiry,
  symbol,
  disabled = false,
}: {
  mode: SendMode;
  recipient: string;
  kind: SendKind;
  setKind: (kind: SendKind) => void;
  linkExpiry: OrderExpiry;
  setLinkExpiry: (expiry: OrderExpiry) => void;
  symbol: TokenSymbol;
  disabled?: boolean;
}) {
  const name = useId();
  if (mode === "link") {
    const expiryProblem = linkExpiryError(expiryInMinutes(linkExpiry));
    return (
      <div className="send-link-options">
        <ExpiryChips
          label={en("Link works for")}
          options={LINK_EXPIRY_OPTIONS}
          value={linkExpiry}
          onChange={setLinkExpiry}
          disabled={disabled}
        />
        {expiryProblem && (
          <p className="form-error" role="alert">
            {say(expiryProblem)}
          </p>
        )}
        <p className="send-public">
          <small>
            {t(
              "Anyone with the link can claim it, so share it only with the person you’re paying.",
            )}{" "}
            {LINK_CAPS[symbol]
              ? t("A link holds at most {cap} {symbol}.", {
                  cap: LINK_CAPS[symbol],
                  symbol,
                })
              : ""}{" "}
            {t("You can cancel it until it’s claimed.")}
          </small>
        </p>
      </div>
    );
  }
  if (!takesDirect(recipient)) return null;
  return (
    <fieldset className="send-choice" disabled={disabled}>
      <legend>{t("How it arrives")}</legend>
      <p className="send-choice-advice">
        <small>
          {t(
            "If it’s your first time sending to this address, a reclaimable transfer is highly recommended.",
          )}
        </small>
      </p>
      {(["refundable", "direct"] as const).map((value) => (
        <label key={value}>
          <input
            type="radio"
            name={name}
            value={value}
            checked={kind === value}
            onChange={() => setKind(value)}
          />
          <span>
            <strong>{say(sendKindCopy[value].title)}</strong>
            <small>
              {say(sendKindCopy[value].claim)} {say(sendKindCopy[value].body)}
            </small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
