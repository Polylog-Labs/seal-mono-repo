export const IDLE_ACCOUNT_POLL_MS = 5 * 60_000;
export const SLOW_ACCOUNT_CHECK_MS = 30_000;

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
