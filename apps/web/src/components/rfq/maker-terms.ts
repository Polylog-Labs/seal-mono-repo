import { plural, t } from "../../../../shared/i18n/core";
import { amountPlaces, formatTokenAmount } from "../../token-amount";
import {
  MAKER_SKIP_REFUSALS,
  type ListedMaker,
  type MakerChoice,
} from "../../rfq-route";
import type { PoolPosition } from "../../types";

export const shortAddress = (address: string) =>
  address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;

/** "All makers", "2 makers", "0x12ab…cdef". */
export function makerChoiceLabel(choice: MakerChoice) {
  return choice.kind === "all"
    ? t("All makers")
    : choice.kind === "one"
      ? shortAddress(choice.maker)
      : plural(choice.makers.length, "# maker", "# makers");
}

/** What a listing accepts, in the sold token. */
export function listingSize(
  listing: Pick<ListedMaker, "minShares" | "maxShares">,
  position?: Pick<PoolPosition, "symbol" | "decimals"> &
    Partial<Pick<PoolPosition, "id" | "mode">>,
) {
  if (!position) return undefined;
  const shareDecimals =
    position.decimals +
    (position.id?.length === 66 && position.mode === "idle" ? 0 : 6);
  const smallest =
    10n **
    BigInt(
      shareDecimals -
        Math.min(amountPlaces(position.symbol), position.decimals),
    );
  // The bounds of what the maker takes: never shown wider than they are.
  const min =
    listing.minShares >= smallest
      ? formatTokenAmount(
          listing.minShares,
          shareDecimals,
          position.symbol,
          "up",
        )
      : undefined;
  // Anything above a trillion tokens is no limit at all.
  if (listing.maxShares >= 10n ** BigInt(shareDecimals + 12))
    return min
      ? t("From {min} {symbol}", { min, symbol: position.symbol })
      : t("Any size");
  const max = `${formatTokenAmount(listing.maxShares, shareDecimals, position.symbol, "down")} ${position.symbol}`;
  return min ? `${min} – ${max}` : t("Up to {max}", { max });
}

export function refusalText(count: number) {
  return count === 0
    ? t("No refusals")
    : count >= MAKER_SKIP_REFUSALS
      ? plural(
          count,
          "{count} refusal · skipped",
          "{count} refusals · skipped",
          { count },
        )
      : plural(count, "{count} refusal", "{count} refusals", { count });
}
