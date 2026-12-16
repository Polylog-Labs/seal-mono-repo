import { en, plural, say, t } from "../../../shared/i18n/core";
import { useState } from "react";
import { formatUnits, parseUnits } from "ethers";
import type { PoolPosition } from "../types";
import { CloseLabel } from "../components/CloseLabel";
import { CombineNotesCard } from "../components/CombineNotesCard";
import {
  ActionReview,
  type ActionReviewDetails,
} from "../components/FundsReview";
import {
  IdleAaveBalances,
  idleAaveTotals,
} from "../components/IdleAaveBalances";
import { PositionConversionEntry } from "../components/PositionConversionEntry";
import { idleAaveSplit } from "../idle-aave-split";
import { formatTokenNumber } from "../token-amount";
import type { TokenSymbol } from "../types";
import { DemoProofStatus } from "./DemoProofStatus";
import {
  demoNoteRows,
  type DemoNotes,
  type DemoPosition,
  type DemoPositionKey,
} from "./demo-notes";
import { demoValue } from "./markets";
import type { DemoProving } from "./use-demo-proving";

/** A review in the section's panel: a combine, or a conversion of `amount` from `source`. */
type Flow =
  | { kind: "combine"; position: DemoPosition }
  | { kind: "convert"; source: DemoPosition; amount: bigint };

const positionLabel = (p: DemoPosition) =>
  `${p.symbol} · ${p.mode === "idle" ? t("Idle") : "Aave"}`;

/**
 * The sandbox's Positions and notes section, as the app's overview has it: each asset's idle and
 * Aave balances and their notes on the left, the conversion ticket on the right. A combine or a
 * conversion reviews in the ticket's place, then returns to it.
 */
export function DemoPositionsSection({
  positions,
  notes,
  hidden,
  proving,
  combine,
  convert,
}: {
  /** The sandbox's positions (demo-notes.ts). */
  positions: readonly DemoPosition[];
  /** Their notes, adding up to their balances. */
  notes: DemoNotes;
  hidden: boolean;
  proving: DemoProving;
  /** Merges a position's notes into one. */
  combine: (key: DemoPositionKey) => void;
  /** Moves `amount` of an asset into Aave (`earn`) or back to its idle balance. */
  convert: (symbol: TokenSymbol, earn: boolean, amount: bigint) => void;
}) {
  const [flow, setFlow] = useState<Flow>();
  const [sourceKey, setSourceKey] = useState<DemoPositionKey>();
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const split = idleAaveSplit(
    positions.map((p) => ({
      symbol: p.symbol,
      decimals: p.decimals,
      mode: p.mode,
      assets: p.balance,
      valueUsd: demoValue(p.balance, p.symbol),
    })),
  );
  const rows = demoNoteRows(notes, positions);
  // Positions a conversion can leave: those whose asset has the other position too.
  const convertible = positions.filter((p) =>
    positions.some((o) => o.symbol === p.symbol && o.mode !== p.mode),
  );
  // The app's conversion ticket reads pool positions; the sandbox's stand in for them.
  const asPool = (p: DemoPosition) => p as unknown as PoolPosition;
  const source =
    convertible.find((p) => p.key === sourceKey) ??
    convertible.find((p) => p.mode === "idle" && p.balance > 0n) ??
    convertible.find((p) => p.balance > 0n) ??
    convertible[0];
  const destination =
    source &&
    convertible.find(
      (p) => p.symbol === source.symbol && p.mode !== source.mode,
    );
  const close = () => {
    proving.cancel();
    setError("");
    setFlow(undefined);
  };
  const review: ActionReviewDetails | undefined =
    flow?.kind === "combine"
      ? {
          title: t("Review combining"),
          symbol: flow.position.symbol as TokenSymbol,
          amount: plural(
            notes[flow.position.key]?.length ?? 0,
            "# note → 1",
            "# notes → 1",
          ),
          caption: t("{position}: one note, the same total.", {
            position: positionLabel(flow.position),
          }),
          details: [
            { label: t("Balance"), value: positionLabel(flow.position) },
          ],
          terms: [
            {
              label: t("Fee"),
              value: t("None in the sandbox"),
              emphasis: true,
            },
            {
              label: t("Network gas"),
              value: t("Paid by the intent service"),
            },
          ],
          note: t("This combine updates your sandbox notes."),
          summaryTitle: t("Combining terms"),
          network: t("Sandbox"),
          confirmLabel: t("Generate combining proof"),
        }
      : flow?.kind === "convert"
        ? {
            title: t("Review conversion"),
            symbol: flow.source.symbol as TokenSymbol,
            amount: `${formatTokenNumber(Number(formatUnits(flow.amount, flow.source.decimals)), flow.source.symbol, "nearest")} ${flow.source.symbol}`,
            details: [
              { label: t("From"), value: positionLabel(flow.source) },
              {
                label: t("To"),
                value: `${flow.source.symbol} · ${flow.source.mode === "idle" ? "Aave" : t("Idle")}`,
              },
            ],
            terms: [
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
          }
        : undefined;
  const confirm = async () => {
    if (!flow) return;
    setError("");
    try {
      const done = await proving.run(
        flow.kind === "combine"
          ? {
              kind: "combine",
              token: flow.position.symbol,
              amount: flow.position.balance,
            }
          : { kind: "convert", token: flow.source.symbol, amount: flow.amount },
      );
      if (!done) return;
      if (flow.kind === "combine") combine(flow.position.key);
      else {
        convert(flow.source.symbol, flow.source.mode === "idle", flow.amount);
        setAmount("");
      }
      setFlow(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <details className="overview-details demo-positions">
      <summary>
        <span>{t("Positions and notes")}</span>
        <span className="overview-details-totals">
          {idleAaveTotals(split, { hidden, shown: true })}
        </span>
      </summary>
      <div className="position-workspace">
        <div className="position-workspace-main">
          <IdleAaveBalances split={split} hidden={hidden} shown />
          <CombineNotesCard
            rows={rows}
            unfinished={[]}
            labelOf={(id) => {
              const position = positions.find((p) => p.id === id);
              return position && positionLabel(position);
            }}
            canSponsor
            busy={proving.running || Boolean(flow)}
            hidden={hidden}
            combine={(id) => {
              const position = positions.find((p) => p.id === id);
              if (!position) return;
              proving.cancel();
              setError("");
              setFlow({ kind: "combine", position });
            }}
            finish={() => {}}
            listAll
          />
        </div>
        {review ? (
          <section
            className="panel position-panel position-ticket position-flow"
            aria-labelledby="demo-position-flow-title"
          >
            <div className="position-flow-head">
              <h2 id="demo-position-flow-title">{review.title}</h2>
              {!proving.running && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={t("Close")}
                  onClick={close}
                >
                  <CloseLabel size={18} />
                </button>
              )}
            </div>
            <ActionReview
              review={review}
              busy={proving.running}
              progress={
                proving.running ? (
                  <DemoProofStatus proving={proving} />
                ) : undefined
              }
              confirm={() => void confirm()}
            />
            {(error || (!proving.running && proving.error)) && (
              <p className="fine-print" role="alert">
                {say(error || proving.error)}
              </p>
            )}
          </section>
        ) : (
          source && (
            <section className="panel position-panel position-ticket">
              <h2>{t("Convert idle / Aave")}</h2>
              <PositionConversionEntry
                demo
                positions={convertible.map(asPool)}
                source={asPool(source)}
                destination={destination && asPool(destination)}
                choose={(position) => {
                  setSourceKey((position as unknown as DemoPosition).key);
                  setAmount("");
                }}
                network={t("Sandbox")}
                amount={amount}
                setAmount={setAmount}
                shares={source.balance}
                shareDecimals={source.decimals}
                hidden={hidden}
                busy={proving.running}
                submissionMethod={proving.method}
                chooseSubmission={proving.setMethod}
                relayConfigured
                canSubmit
                needsWallet={false}
                submit={() => {
                  let value = 0n;
                  try {
                    value = parseUnits(amount, source.decimals);
                  } catch {
                    return;
                  }
                  if (value <= 0n || value > source.balance) {
                    setError(en("The amount exceeds this position's balance."));
                    return;
                  }
                  proving.cancel();
                  setError("");
                  setFlow({ kind: "convert", source, amount: value });
                }}
              />
              {error && (
                <p className="fine-print" role="alert">
                  {say(error)}
                </p>
              )}
            </section>
          )
        )}
      </div>
    </details>
  );
}
