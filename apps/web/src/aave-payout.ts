import type { PoolPosition } from "./types";

export function preferEarning<T extends Pick<PoolPosition, "mode">>(
  held: readonly T[],
): T | undefined {
  return held.find((p) => p.mode === "aave") ?? held[0];
}
