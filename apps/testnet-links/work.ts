// A solution has independent short puzzles. This keeps the variance of
// total work small and lets the worker report progress without a timer.
export const parts = 32;
export const lifetime = 10 * 60_000;
export const minBits = 12;
export const maxBits = 19;

export interface Challenge {
  seed: string;
  bits: number;
  until: number;
}

export const assets = ["USDC", "USDT"] as const;
export type Asset = (typeof assets)[number];
export function isAsset(value: unknown): value is Asset {
  return assets.some((asset) => value === asset);
}
export interface Campaign {
  asset: Asset;
  id: string;
  count: number;
  amount: string;
  expires: number;
  remaining: number;
}

// Input is 32 seed bytes, a one-byte puzzle number and a big-endian u32.
export function puzzle(seed: string) {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error("Bad challenge");
  const input = new Uint8Array(37);
  for (let i = 0; i < 32; i++)
    input[i] = parseInt(seed.slice(2 * i, 2 * i + 2), 16);
  return input;
}

export function passes(digest: Uint8Array, bits: number) {
  const leading = (digest[0] << 16) | (digest[1] << 8) | digest[2];
  return leading < 2 ** (24 - bits);
}
