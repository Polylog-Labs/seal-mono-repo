import { t } from "../../../../shared/i18n/core";
import type { ListedMaker } from "../../rfq-route";
import type { PoolPosition } from "../../types";
import { listingSize } from "./maker-terms";

function name(position?: PoolPosition) {
  if (!position) return t("Unknown");
  return position.mode === "aave"
    ? `${position.symbol} (Aave)`
    : position.symbol;
}

/** Each side of a pair may use a different share scale, even for the same symbol. */
export function RfqMakerPairs({
  listing,
  positions,
}: {
  listing: ListedMaker;
  positions: ReadonlyMap<string, PoolPosition>;
}) {
  return (
    <span className="rfq-maker-pairs">
      {listing.pairs.map(({ sellPosition, buyPosition }) => {
        const sell = positions.get(sellPosition.toLowerCase());
        const buy = positions.get(buyPosition.toLowerCase());
        const range = listingSize(listing, sell);
        return (
          <span
            className="rfq-maker-pair"
            key={`${sellPosition}:${buyPosition}`}
          >
            <span>
              {name(sell)} → {name(buy)}
            </span>
            {range && <span>{range}</span>}
          </span>
        );
      })}
    </span>
  );
}
