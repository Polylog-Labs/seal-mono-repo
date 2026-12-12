import type { PoolTip } from "./relayer-availability";
import type { SealAccountWallet } from "./seal-account";
import { isFinalInFlight } from "@seal-pool/sdk/stark";

export const IDLE_ACCOUNT_POLL_MS = 5 * 60_000;
export const SLOW_ACCOUNT_CHECK_MS = 30_000;

/**
 * Only the background timer can skip a sync. Every deposit and spend (including
 * a batch settlement) appends leaves. A changed count means we need the logs,
 * regardless of whether the relayer delivered a memo. An equal count is only
 * a hint: recheck the chain and vault rates every minute even if it stays equal.
 */
export async function canSkipAccountSync(
  wallet: SealAccountWallet,
  syncedAt: number,
  tip?: PoolTip,
) {
  const now = Date.now();
  const view = wallet.view;
  if (!view || !syncedAt || now < syncedAt || now - syncedAt >= 60_000)
    return false;
  const { inFlight, intents, legs } = wallet.sdk.state;
  if (
    inFlight.some((record) => !isFinalInFlight(record.state)) ||
    intents.some((order) => !order.cancelled && order.expiresAt >= view.time) ||
    legs.some((leg) => leg.deadline >= view.time)
  )
    return false;
  if (
    tip &&
    tip.block > view.head.number &&
    tip.timestamp > view.time &&
    tip.timestamp * 1000 <= now &&
    now - tip.timestamp * 1000 < 30_000
  )
    return tip.leaves === view.leaves.length;
  // Older or unavailable relayer: one public read through the selected RPC.
  try {
    return (await wallet.pool.nextIndex()) === BigInt(view.leaves.length);
  } catch {
    return false;
  }
}

/** Wait after each completed scan so slow reads never stack up or run nonstop. */
export function pollAccount(
  refresh: () => Promise<unknown>,
  interval: () => number,
) {
  let stopped = false;
  let running = false;
  let completedAt: number | undefined;
  let failures = 0;
  const delay = () =>
    failures > 0 && failures <= 3
      ? Math.min(5000 * 2 ** (failures - 1), interval())
      : interval();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = async () => {
    if (stopped || running) return;
    clearTimeout(timer);
    running = true;
    try {
      await refresh();
      failures = 0;
    } catch {
      failures++;
      // The caller owns the error display. A failed read still needs a retry.
    } finally {
      running = false;
      completedAt = Date.now();
      if (!stopped) timer = setTimeout(() => void check(), delay());
    }
  };
  void check();
  return {
    check,
    checkIfDue() {
      if (
        failures ||
        completedAt === undefined ||
        Date.now() - completedAt >= interval()
      )
        return check();
      return Promise.resolve();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
