import { t } from "../../../../shared/i18n/core";
import type { ListedMaker, MakerChoice } from "../../rfq-route";
import type { PoolPosition } from "../../types";
import { refusalText, shortAddress } from "./maker-terms";
import { RfqMakerPairs } from "./RfqMakerPairs";

export function RfqMakerCard({
  listing,
  positions,
  count,
  choice,
  onChoice,
}: {
  listing: ListedMaker;
  positions: ReadonlyMap<string, PoolPosition>;
  count: number;
  choice: MakerChoice;
  onChoice: (choice: MakerChoice) => void;
}) {
  const key = listing.maker.toLowerCase();
  const list = choice.kind === "list" ? choice.makers : [];
  const toggle = (maker: string, on: boolean) => {
    const rest = list.filter((m) => m.toLowerCase() !== maker.toLowerCase());
    onChoice({ kind: "list", makers: on ? [...rest, maker] : rest });
  };
  const control =
    choice.kind === "list" ? (
      <input
        type="checkbox"
        checked={list.some((m) => m.toLowerCase() === key)}
        onChange={(event) => toggle(listing.maker, event.currentTarget.checked)}
        aria-label={t("Ask {maker}", {
          maker: shortAddress(listing.maker),
        })}
      />
    ) : choice.kind === "one" ? (
      <input
        type="radio"
        name="rfq-maker"
        checked={choice.maker.toLowerCase() === key}
        onChange={() => onChoice({ kind: "one", maker: listing.maker })}
        aria-label={t("Ask only {maker}", {
          maker: shortAddress(listing.maker),
        })}
      />
    ) : undefined;
  const Card = control ? "label" : "div";
  return (
    <Card className="rfq-maker-card">
      {control}
      <span className="rfq-maker-body">
        <span className="rfq-maker-head">
          <strong title={listing.maker}>{shortAddress(listing.maker)}</strong>
          <span className={`rfq-maker-score${count ? " has-refusals" : ""}`}>
            {refusalText(count)}
          </span>
        </span>
        <RfqMakerPairs listing={listing} positions={positions} />
      </span>
    </Card>
  );
}
