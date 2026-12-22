import base from "../../config/relay-oracles.base.json" with { type: "json" };
import ethereum from "../../config/relay-oracles.ethereum.json" with { type: "json" };

type Feed = { address: string; decimals: number; maxAgeSeconds: number };

export function ethereumRelayOracles(forkMaxAgeSeconds?: number) {
  return relayOracles(ethereum, forkMaxAgeSeconds);
}

export function baseRelayOracles() {
  return { ...relayOracles(base), ...base.networkFees };
}

/** Fee assets are identified by underlying address. A fork may age its frozen rounds. */
function relayOracles(
  policy: typeof ethereum | typeof base,
  forkMaxAgeSeconds?: number,
) {
  const feed = ({ address, decimals, maxAgeSeconds }: Feed) => ({
    address,
    decimals,
    maxAgeSeconds: forkMaxAgeSeconds ?? maxAgeSeconds,
  });
  const assets = Object.fromEntries(
    Object.entries(policy.assets).map(
      ([address, asset]) =>
        [
          address.toLowerCase(),
          {
            symbol: asset.symbol,
            decimals: asset.decimals,
            nativeWrapped: "nativeWrapped" in asset && asset.nativeWrapped,
            usd: "usd" in asset ? [asset.usd].flat().map(feed) : [],
          },
        ] as const,
    ),
  );
  return { nativeUsd: [feed(policy.nativeUsd)], assets };
}
