import { useId } from "react";
import { Lock } from "lucide-react";
import { jazzicon } from "../jazzicon";
import { t } from "../../../shared/i18n/core";
import "./address-avatar.css";

/**
 * A small identicon drawn from an address, so each destination is
 * recognisable at a glance. Generated locally; wallet-supplied icons are
 * untrusted and never rendered. SEAL accounts and addresses use a square
 * grid (a SEAL payment address adds a lock badge); a public wallet address
 * uses MetaMask's round Jazzicon, so the two never look alike.
 */
export function AddressAvatar({
  address,
  size = 28,
  seal = false,
  wallet = false,
}: {
  address: string;
  size?: number;
  /** A private SEAL payment address rather than a public wallet address. */
  seal?: boolean;
  /** A public wallet (EOA) address: MetaMask's round Jazzicon instead of the SEAL grid. */
  wallet?: boolean;
}) {
  if (wallet) return <WalletAvatar address={address} size={size} />;
  let hash = 2166136261;
  for (const char of address.toLowerCase())
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  const next = () => {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    return (hash >>> 0) / 4294967296;
  };
  const hue = Math.floor(next() * 360);
  const background = `hsl(${hue} 55% 22%)`;
  const foreground = `hsl(${(hue + 40 + Math.floor(next() * 80)) % 360} 75% 62%)`;
  const cells: [number, number][] = [];
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++)
      if (next() > 0.5) {
        cells.push([x, y]);
        if (x < 2) cells.push([4 - x, y]);
      }
  const icon = (
    <svg
      className="address-avatar"
      width={size}
      height={size}
      viewBox="0 0 5 5"
      aria-hidden="true"
      shapeRendering="crispEdges"
    >
      <rect width="5" height="5" fill={background} />
      {cells.map(([x, y]) => (
        <rect
          key={`${x}-${y}`}
          x={x}
          y={y}
          width="1"
          height="1"
          fill={foreground}
        />
      ))}
    </svg>
  );
  if (!seal) return icon;
  return (
    <span
      className="address-avatar-seal"
      style={{ width: size, height: size }}
      title={t("SEAL payment address")}
    >
      {icon}
      <span className="address-avatar-lock">
        <Lock size={Math.max(8, Math.round(size * 0.36))} strokeWidth={2.8} />
      </span>
    </span>
  );
}

/**
 * A wallet address as MetaMask, CoW Swap and most wallets draw it: round, in soft colour fields,
 * so it never reads as a SEAL account's square grid.
 */
function WalletAvatar({ address, size }: { address: string; size: number }) {
  const clip = useId();
  const icon = jazzicon(address, 100);
  return (
    <svg
      className="address-avatar address-avatar-wallet"
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
    >
      <clipPath id={clip}>
        <circle cx="50" cy="50" r="50" />
      </clipPath>
      <g clipPath={`url(#${clip})`}>
        <rect width="100" height="100" fill={icon.background} />
        {icon.shapes.map((shape, index) => (
          <rect
            key={index}
            width="100"
            height="100"
            fill={shape.fill}
            transform={`translate(${shape.x} ${shape.y}) rotate(${shape.rotate} 50 50)`}
          />
        ))}
      </g>
    </svg>
  );
}

export function shortAddress(address: string) {
  return address.length > 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}
