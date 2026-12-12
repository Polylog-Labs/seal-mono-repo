import {
  freeFunds,
  fundsName,
  type FundsRemedy,
  type PositionFunds,
} from "../position-funds";
import { say } from "../../../shared/i18n/core";
import "./funds-from.css";

/**
 * Which of a token's positions a sale or withdrawal spends, with what each can pay: notes of two
 * positions never go into one order, so the card names the one it uses and the other stays one
 * click away.
 */
export function FundsFrom({
  label,
  positions,
  chosen,
  amount,
  onChoose,
  disabled = false,
}: {
  /** What the switch picks, for assistive technology: "Sell from", "Withdraw from". */
  label: string;
  positions: readonly PositionFunds[];
  chosen: string;
  amount: (units: bigint) => string;
  onChoose: (position: PositionFunds) => void;
  disabled?: boolean;
}) {
  return (
    <div className="funds-from" role="group" aria-label={say(label)}>
      {positions.map((p) => (
        <button
          key={p.id}
          type="button"
          aria-pressed={p.id === chosen}
          disabled={disabled}
          onClick={() => onChoose(p)}
        >
          {say(fundsName(p.mode))} <span>{amount(freeFunds(p))}</span>
        </button>
      ))}
    </div>
  );
}

/** Why the amount doesn't fit the chosen position, said before any proof, with the ways out. */
export function FundsShortfallNote({
  lines,
  remedies,
  onRemedy,
  disabled = false,
}: {
  lines: readonly string[];
  remedies: readonly FundsRemedy[];
  onRemedy: (remedy: FundsRemedy) => void;
  disabled?: boolean;
}) {
  if (!lines.length) return null;
  return (
    <div className="funds-shortfall" role="status">
      {lines.map((line) => (
        <p key={line}>{say(line)}</p>
      ))}
      {remedies.length > 0 && (
        <div className="funds-remedies">
          {remedies.map((remedy) => (
            <button
              key={remedy.label}
              type="button"
              className="funds-remedy"
              disabled={disabled}
              onClick={() => onRemedy(remedy)}
            >
              {say(remedy.label)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
