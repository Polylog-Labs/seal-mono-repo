import { ChevronRight, Users } from "lucide-react";
import { plural, t } from "../../../../shared/i18n/core";
import { pairListings, type ListedMaker } from "../../rfq-route";
import type { PoolPosition } from "../../types";
import { listingSize, shortAddress } from "./maker-terms";
import "./rfq-makers.css";

export function RfqMakerSummary({
  makers,
  sell,
  buy,
  buyPositions,
  onOpen,
  disabled,
}: {
  makers: readonly ListedMaker[];
  sell: PoolPosition;
  buy: PoolPosition;
  buyPositions: readonly string[];
  onOpen: () => void;
  disabled: boolean;
}) {
  const listed = new Set(
    pairListings(makers, sell.id, buyPositions).map((l) =>
      l.maker.toLowerCase(),
    ),
  );
  return (
    <section className="dark-pool-makers" aria-label={t("Makers")}>
      <div className="dark-pool-makers-head">
        <span>
          <Users size={15} aria-hidden="true" />
          {plural(makers.length, "# maker listed", "# makers listed")}
        </span>
        <button
          type="button"
          className="text-button"
          onClick={onOpen}
          disabled={disabled}
        >
          {t("Makers")}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
      <ul>
        {makers.map((listing) => (
          <li key={listing.maker.toLowerCase()}>
            <span className="dark-pool-maker" title={listing.maker}>
              {shortAddress(listing.maker)}
            </span>
            <span>
              {listed.has(listing.maker.toLowerCase())
                ? listingSize(listing, sell)
                : t("Doesn’t quote {sell} → {buy}", {
                    sell: sell.symbol,
                    buy: buy.symbol,
                  })}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
