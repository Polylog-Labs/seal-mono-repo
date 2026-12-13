import type { StatementScreeningList } from "@seal-pool/sdk/stark";

const DAY = 86_400_000;
const RETRY = 60_000;

/** Only a well-formed, nonempty snapshot supplies screening results. */
async function loadScreeningList(
  request: typeof fetch,
  // A cold browser waits for the server’s 30-second refresh budget and cached fallback.
  timeoutMs = 35_000,
): Promise<StatementScreeningList> {
  const response = await request("/api/deposit-screening", {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error("Label source unavailable");
  const snapshot = await response.json();
  if (
    typeof snapshot?.revision !== "string" ||
    !/^[0-9a-f]{40}$/.test(snapshot.revision) ||
    !Number.isSafeInteger(snapshot.checkedAt) ||
    snapshot.checkedAt <= 0 ||
    snapshot.checkedAt > Date.now() + 60_000 ||
    !Array.isArray(snapshot.addresses) ||
    !snapshot.addresses.length ||
    !snapshot.addresses.every(
      (a: unknown) => typeof a === "string" && /^0x[0-9a-f]{40}$/.test(a),
    )
  )
    throw new Error("Invalid deposit screening list");

  const addresses = new Set<string>(snapshot.addresses);
  return {
    revision: snapshot.revision,
    checkedAt: snapshot.checkedAt,
    isListed: (address) => addresses.has(address.toLowerCase()),
  };
}

/** The whole list is public. Funding addresses stay in this browser. */
export function createDepositScreening(
  enabled: boolean,
  request: typeof fetch = (...args) => fetch(...args),
) {
  let index: StatementScreeningList | undefined;
  let loading: Promise<void> | undefined;
  let nextRefresh = 0;
  const refresh = async () => {
    const snapshot = await loadScreeningList(
      request,
      index ? 5_000 : undefined,
    );
    if (!index || snapshot.checkedAt >= index.checkedAt) index = snapshot;
    // An older snapshot from the server is usable while its source is offline.
    nextRefresh = Math.max(index.checkedAt + DAY, Date.now() + RETRY);
  };
  const checkDepositAddresses = async (...addresses: string[]) => {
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
    if (addresses.some(index.isListed))
      throw new Error(
        "This funding address is on the deposit screening list used to operate this app.",
      );
  };

  // Both creating and checking a statement use this optional SDK callback.
  const statementScreening = enabled
    ? () => loadScreeningList(request).catch(() => undefined)
    : undefined;
  return { checkDepositAddresses, statementScreening };
}

export const { checkDepositAddresses, statementScreening } =
  createDepositScreening(import.meta.env.VITE_DEPOSIT_SCREENING === "true");
