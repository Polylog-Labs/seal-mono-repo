import { t } from "../../../../shared/i18n/core";
import {
  chosenMakers,
  RFQ_ASK_MAKERS,
  type ListedMaker,
  type MakerChoice,
} from "../../rfq-route";
import type { PoolPosition } from "../../types";
import { Modal } from "../Modal";
import { RfqMakerCard } from "./RfqMakerCard";
import "./rfq-makers.css";

function selectGroup(
  kind: MakerChoice["kind"],
  current: MakerChoice,
  makers: readonly ListedMaker[],
): MakerChoice {
  if (kind === current.kind) return current;
  if (kind === "all") return { kind };
  if (kind === "list") {
    return {
      kind,
      makers:
        current.kind === "one" ? [current.maker] : makers.map((m) => m.maker),
    };
  }
  const first = current.kind === "list" ? current.makers[0] : undefined;
  return { kind, maker: first ?? makers[0]?.maker ?? "" };
}

/**
 * The verified makers, in the side dock: what each quotes, how often it has
 * refused this device, and which of them a request for private quotes may go to.
 */
export function RfqMakersPanel({
  makers,
  positions,
  refusals,
  choice,
  onChoice,
  close,
}: {
  makers: readonly ListedMaker[];
  positions: readonly PoolPosition[];
  /** Refusals per maker, by lowercase address. */
  refusals: Record<string, number>;
  choice: MakerChoice;
  onChoice: (choice: MakerChoice) => void;
  close: () => void;
}) {
  const asked = new Set(
    chosenMakers(makers, choice, refusals).map((m) => m.maker.toLowerCase()),
  );
  const byId = new Map(
    positions.map((position) => [position.id.toLowerCase(), position]),
  );
  return (
    <Modal
      title={t("Makers")}
      compact
      close={close}
      className="rfq-makers-panel"
    >
      <div className="rfq-makers">
        <div
          className="segmented-control"
          role="group"
          aria-label={t("Ask which makers")}
        >
          {(
            [
              ["all", t("All makers")],
              ["list", t("My list")],
              ["one", t("One maker")],
            ] as const
          ).map(([kind, text]) => (
            <button
              type="button"
              key={kind}
              aria-pressed={choice.kind === kind}
              onClick={() => onChoice(selectGroup(kind, choice, makers))}
            >
              {text}
            </button>
          ))}
        </div>
        <ul className="rfq-maker-list" aria-label={t("Listed makers")}>
          {makers.map((listing) => {
            const key = listing.maker.toLowerCase();
            return (
              <li
                key={key}
                className={asked.has(key) ? undefined : "is-skipped"}
              >
                <RfqMakerCard
                  listing={listing}
                  positions={byId}
                  count={refusals[key] ?? 0}
                  choice={choice}
                  onChoice={onChoice}
                />
              </li>
            );
          })}
        </ul>
        <p className="fine-print">
          {t(
            "Only the selected trading desks receive the pair and rounded size. Up to {makers} desks are chosen at random per request.",
            {
              makers: RFQ_ASK_MAKERS,
            },
          )}
        </p>
      </div>
    </Modal>
  );
}
