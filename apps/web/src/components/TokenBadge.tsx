import { tokenIcons } from "../../../shared/token-icons";
import type { ReactNode } from "react";
import { Sprout } from "lucide-react";
import type { TokenSymbol } from "../assets";
export function TokenBadge({
  symbol,
  small = false,
  earning = false,
}: {
  symbol: TokenSymbol;
  small?: boolean;
  /** The yield-bearing (Aave) version: marked with a sprout. */
  earning?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`token-badge asset-logo ${symbol.toLowerCase()} ${small ? "small" : ""}${earning ? " earning" : ""}`}
    >
      {earning && (
        <span className="token-sprout">
          <Sprout size={10} strokeWidth={2.6} />
        </span>
      )}
      {tokenIcons[symbol] ? (
        <img
          src={tokenIcons[symbol]}
          alt=""
          width="32"
          height="32"
          decoding="async"
        />
      ) : (
        symbol.slice(0, 1)
      )}
    </span>
  );
}
/**
 * Two tokens' logos overlapping, the first behind the second: what a swap sold and bought. A token
 * no record names is an empty circle, never a guess.
 */
export function TokenPair({
  first,
  second,
}: {
  first?: string;
  second?: string;
}) {
  const logo = (symbol?: string) =>
    symbol ? (
      <TokenBadge symbol={symbol as TokenSymbol} small />
    ) : (
      <span className="token-badge small token-pair-unknown" />
    );
  return (
    <span className="token-pair" aria-hidden="true">
      {logo(first)}
      {logo(second)}
    </span>
  );
}
export function Tag({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return <span className={`tag ${className}`}>{children}</span>;
}
