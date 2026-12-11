/** Tor and IPFS mirrors of the app. They default to on-chain prices and may
 * reach the relayer through their own origin. */
export function isMirrorHost(
  hostname = typeof location === "undefined" ? "" : location.hostname,
) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host.endsWith(".onion") ||
    host.includes(".ipfs.") ||
    host.includes(".ipns.") ||
    host.endsWith(".eth.limo")
  );
}

export const pageOrigin = () =>
  typeof location === "undefined" ? undefined : location.origin;
