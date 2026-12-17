import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { en } from "../../../../shared/i18n/core";
import {
  afterMiss,
  MAX_READING_AGE_MS,
  type Reading,
} from "../../gas-station/fee-reading";

/** Expire even if the next poll is late, suspended or still waiting on the RPC. */
export function useFeeReading<T>() {
  const [reading, set] = useState<Reading<T>>({ state: "loading" });
  useEffect(() => {
    if (reading.state !== "ok") return;
    const delay = reading.receivedAt + MAX_READING_AGE_MS - Date.now();
    const expiry = setTimeout(() => {
      set((last) =>
        last !== reading
          ? last
          : {
              state: "unavailable",
              reason: en("Gas price unavailable"),
            },
      );
    }, delay);
    return () => clearTimeout(expiry);
  }, [reading]);
  return [reading, set] as const;
}

export async function readFees<T>(
  pending: Promise<T>,
  publish: Dispatch<SetStateAction<Reading<T>>>,
  active: () => boolean,
) {
  try {
    const value = await pending;
    if (active()) publish({ state: "ok", value, receivedAt: Date.now() });
  } catch (error) {
    if (!active()) return;
    const reason =
      error instanceof Error &&
      /RPC|Ethereum|Base|fee|block|chain/i.test(error.message)
        ? error.message
        : en("RPC unreachable");
    const now = Date.now();
    publish((last) => afterMiss(last, reason, now));
  }
}
