import { useId, useState, type ReactNode } from "react";
import { Check, Layers } from "lucide-react";
import { formatUnits } from "ethers";
import { formatAssetUnits } from "../assets";
import { formatTokenNumber } from "../token-amount";
import {
  noteCount,
  unfinishedText,
  unfinishedWait,
  type PositionNotes,
  type UnfinishedCombine,
} from "../combine-notes";
import type { TokenSymbol } from "../types";
import { PositionSelect, type PositionOption } from "./PositionSelect";
import { TokenBadge } from "./TokenBadge";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./combine-notes.css";

/** Notes, like bills: when having many is fine, and when to combine. */
export const NOTES_GUIDE = en(
  "Each balance is held as notes, like bills in a wallet. Having many is fine. A send, swap or withdrawal uses up to two at once, so combine when you want to use a whole balance in one go, or to tidy up small notes. A limit order holds whole notes, so a note the size of an order you plan is worth keeping.",
);

/**
 * The notes card. On the Transfers page it shows only when something needs doing: a balance one
 * action can't use all of, a combine that stopped partway, or received payments to collect. In the
 * overview's Positions and notes section (`listAll`) it lists every balance's notes.
 */
export function CombineNotesCard({
  rows,
  unfinished,
  labelOf,
  incoming = 0,
  canSponsor,
  busy,
  hidden,
  feeOptions = [],
  feePosition,
  chooseFee,
  combine,
  collect,
  finish,
  listAll = false,
  walletFunded = false,
  relayed = false,
}: {
  rows: readonly PositionNotes[];
  unfinished: readonly UnfinishedCombine[];
  /** A position's name, such as "USDT · Idle". */
  labelOf: (position: string) => string | undefined;
  /** Received payments waiting to be collected (Transfers only). */
  incoming?: number;
  /** The intent service submits combines here. */
  canSponsor: boolean;
  busy: boolean;
  hidden: boolean;
  /** Balances that can pay a collection's fee. */
  feeOptions?: readonly PositionOption[];
  feePosition?: string;
  chooseFee?: (position: string) => void;
  combine: (position: string) => void;
  collect?: () => void;
  finish: (job: string) => void;
  /** Every balance's notes, even when none needs combining: the overview's notes view. */
  listAll?: boolean;
  /** The account's own wallet sends each step and pays its gas: there is no fee to choose. */
  walletFunded?: boolean;
  /** The relayer sends each step, its fee from the note the step spends: none to choose either. */
  relayed?: boolean;
}) {
  const canAct = canSponsor || walletFunded || relayed;
  const feeChosen = !walletFunded && !relayed;
  const toCombine = rows.some((row) => row.combine);
  const listed = toCombine || (listAll && rows.length > 0);
  if (!listed && !unfinished.length && !incoming) return null;
  const value = (assets: bigint, row: PositionNotes) =>
    hidden
      ? "••••"
      : formatAssetUnits(
          Number(formatUnits(assets, row.decimals)),
          row.symbol as TokenSymbol,
        );
  return (
    <section
      className="panel combine-notes"
      aria-labelledby="combine-notes-title"
    >
      <div className="combine-notes-head">
        <span className="combine-notes-icon" aria-hidden="true">
          <Layers size={18} />
        </span>
        <div>
          <h2 id="combine-notes-title">
            {incoming ? t("Collect your payments") : t("Your notes")}
          </h2>
          {(incoming > 0 || listed) && (
            <p>
              {incoming
                ? plural(
                    incoming,
                    "You have {count} received payment to collect into your balance.",
                    "You have {count} received payments to collect into your balance.",
                    { count: incoming },
                  )
                : say(NOTES_GUIDE)}
            </p>
          )}
        </div>
      </div>
      {unfinished.map((job) => (
        <div className="combine-notes-unfinished" role="status" key={job.id}>
          <p>
            <strong>
              {unfinishedText(
                job,
                job.position ? labelOf(job.position) : undefined,
              )}
            </strong>{" "}
            {unfinishedWait(job)}
          </p>
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => finish(job.id)}
          >
            {t("Finish combining")}
          </button>
        </div>
      ))}
      {incoming > 0 &&
        canAct &&
        (!feeChosen || feeOptions.length > 0) &&
        collect && (
          <div className="combine-notes-form">
            {feeChosen && feeOptions.length > 0 && (
              <PositionSelect
                label={t("Pay the fee from")}
                value={
                  feeOptions.some((p) => p.id === feePosition)
                    ? feePosition!
                    : feeOptions[0].id
                }
                options={feeOptions}
                onChange={(position) => chooseFee?.(position)}
                disabled={busy}
              />
            )}
            <button
              type="button"
              className="button primary"
              disabled={busy || unfinished.length > 0}
              onClick={collect}
            >
              {t("Review collecting")}
            </button>
          </div>
        )}
      {listed && (
        <>
          {incoming > 0 && (
            <p className="combine-notes-guide">{say(NOTES_GUIDE)}</p>
          )}
          <ul className="combine-notes-list" aria-label={t("Notes by balance")}>
            {rows.map((row) => (
              <NotesRow
                key={row.id}
                row={row}
                value={(assets) => value(assets, row)}
                amount={(assets) =>
                  hidden
                    ? "••••"
                    : `${formatTokenNumber(Number(formatUnits(assets, row.decimals)), row.symbol, "down")} ${row.symbol}`
                }
                action={
                  row.combine &&
                  canAct && (
                    <button
                      type="button"
                      className="button secondary small-button combine-notes-action"
                      aria-label={plural(
                        row.notes,
                        "Combine {count} {position} note into 1",
                        "Combine {count} {position} notes into 1",
                        { count: row.notes, position: say(row.label) },
                      )}
                      disabled={busy || unfinished.length > 0}
                      onClick={() => combine(row.id)}
                    >
                      {t("Combine {count} → 1", { count: row.notes })}
                    </button>
                  )
                }
              />
            ))}
          </ul>
        </>
      )}
      {(toCombine || incoming > 0) && (
        <p className="combine-notes-fee">
          {walletFunded
            ? t("Your wallet sends each step and pays its gas in ETH.")
            : relayed
              ? incoming
                ? t(
                    "The intent service pays the gas. Each payment pays its fee from its own amount.",
                  )
                : t(
                    "The intent service pays the gas. Its fee comes from the balance you combine.",
                  )
              : canSponsor
                ? incoming
                  ? t(
                      "The intent service pays the gas. Its fee comes from the balance you choose.",
                    )
                  : t(
                      "The intent service pays the gas. Its fee comes from the balance you combine.",
                    )
                : t(
                    "Combining needs the intent service, which this network doesn’t offer.",
                  )}
        </p>
      )}
    </section>
  );
}

/**
 * One balance's row. The row itself is a button: it opens the balance's notes under it, one line
 * each, largest first; the Combine button beside it does only its own thing.
 */
function NotesRow({
  row,
  value,
  amount,
  action,
}: {
  row: PositionNotes;
  /** The balance's value, as the card shows it. */
  value: (assets: bigint) => string;
  /** One note, in the asset. */
  amount: (assets: bigint) => string;
  action: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li
      className="combine-notes-row"
      data-open={open || undefined}
      // The gaps around the row's button toggle it too; the Combine button doesn't.
      onClick={(event) => {
        if (event.target === event.currentTarget) setOpen(!open);
      }}
    >
      <button
        type="button"
        className="combine-notes-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span className="combine-notes-badge">
          <TokenBadge
            symbol={row.symbol as TokenSymbol}
            earning={row.mode === "aave"}
          />
        </span>
        <span className="combine-notes-position">
          <strong>{say(row.label)}</strong>
          <small>
            {noteCount(row.notes + row.held)} · {value(row.assets)}
          </small>
        </span>
        <span className="combine-notes-verdict">
          {row.combine ? (
            <>
              <strong>{t("Combine to use all of it in one action")}</strong>
              <small>
                {t("One action can use up to {amount} now.", {
                  amount: value(row.oneAction),
                })}
                {row.held > 0 &&
                  ` ${plural(row.held, "{count} note is held by an open order; combining leaves it.", "{count} notes are held by an open order; combining leaves them.", { count: row.held })}`}
              </small>
            </>
          ) : (
            <span className="combine-notes-fine">
              <Check size={14} aria-hidden="true" />
              {t("No need to combine")}
            </span>
          )}
        </span>
      </button>
      {action}
      <div id={id} className="combine-notes-detail">
        <div>
          <ol aria-label={t("{position} notes", { position: say(row.label) })}>
            {row.each.map((note, index) => (
              <li key={index}>
                <span className="combine-notes-note-name">
                  {t("Note {number}", { number: index + 1 })}
                </span>
                <span className="combine-notes-note-amount">
                  {amount(note.assets)}
                </span>
                {note.held && (
                  <span className="combine-notes-note-held">
                    {t("In an open order")}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </li>
  );
}
