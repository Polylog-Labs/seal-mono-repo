const DAY = 86_400_000;
const RETRY = 60_000;
type Index = { addresses: Set<string>; checkedAt: number };

/** The whole list is public. Funding addresses stay in this browser. */
export function depositAddressCheck(
  enabled: boolean,
  request: typeof fetch = (...args) => fetch(...args),
) {
  let index: Index | undefined;
  let loading: Promise<void> | undefined;
  let nextRefresh = 0;
  const refresh = async () => {
    const response = await request("/api/deposit-screening", {
      // A cold browser waits for the server’s 30-second refresh budget and cached fallback.
      signal: AbortSignal.timeout(index ? 5_000 : 35_000),
    });
    if (!response.ok) throw new Error("Label source unavailable");
    const snapshot = await response.json();
    const now = Date.now();
    if (
      !/^[0-9a-f]{40}$/.test(snapshot.revision) ||
      !Number.isSafeInteger(snapshot.checkedAt) ||
      snapshot.checkedAt <= 0 ||
      snapshot.checkedAt > now + 60_000 ||
      !Array.isArray(snapshot.addresses) ||
      !snapshot.addresses.length ||
      !snapshot.addresses.every(
        (a: unknown) => typeof a === "string" && /^0x[0-9a-f]{40}$/.test(a),
      )
    )
      throw new Error("Invalid deposit screening list");

    if (!index || snapshot.checkedAt >= index.checkedAt) {
      index = {
        addresses: new Set<string>(snapshot.addresses),
        checkedAt: snapshot.checkedAt,
      };
    }
    // An older snapshot from the server is usable while its source is offline.
    nextRefresh = Math.max(index.checkedAt + DAY, now + RETRY);
  };
  return async (...addresses: string[]) => {
    if (!enabled) return;
    for (const address of addresses)
      if (!/^0x[0-9a-f]{40}$/i.test(address))
        throw new Error("Invalid deposit address.");
    if (!loading && Date.now() >= nextRefresh) {
      loading = refresh()
        .catch(() => {
          nextRefresh = Date.now() + RETRY;
        })
        .finally(() => {
          loading = undefined;
        });
    }
    // Apply a due refresh to this deposit. On failure the last complete set still applies.
    await loading;
    if (!index)
      throw new Error(
        "Deposit screening is temporarily unavailable. Try again shortly.",
      );
    const listed = index.addresses;
    if (addresses.some((address) => listed.has(address.toLowerCase())))
      throw new Error(
        "This funding address is on the deposit screening list used to operate this app.",
      );
  };
}

export const checkDepositAddresses = depositAddressCheck(
  import.meta.env.VITE_DEPOSIT_SCREENING === "true",
);
