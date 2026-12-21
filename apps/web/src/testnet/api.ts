import sepolia from "../../../../config/sepolia/testnet-config.json" with { type: "json" };
import {
  maxBits,
  minBits,
  type Challenge,
} from "../../../testnet-links/work.ts";
import { iPhoneApp } from "../platform/shell";
import { decodePaymentLink, paymentLinkFragment } from "../seal-payments";

// Never accept an endpoint, redirect or wallet URL from a query string, a
// donated link or the dispenser response. Only a confirmed donation leaves the tab.
// As with the wallet's onion mirror, keep requests on that same service.
const relayer =
  location.protocol === "http:" && location.hostname.endsWith(".onion")
    ? location.origin
    : sepolia.relayerUrl;
const base = relayer + "/relay/testnet/";
const pool = sepolia.pool.toLowerCase();
export const receiptKey = "seal:dispenser:" + pool;

export class Unavailable extends Error {
  readonly status: number;
  constructor(status = 0) {
    super("Dispenser unavailable");
    this.status = status;
  }
}

async function request(path: string, signal: AbortSignal, data?: object) {
  const response = await fetch(base + path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    method: data ? "POST" : "GET",
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    ...(data && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }),
  });
  if (!response.ok) throw new Unavailable(response.status);
  return response.json();
}

export const claimAssets = ["USDC", "USDT"] as const;
export type ClaimAsset = (typeof claimAssets)[number];

// Omitting the asset keeps the original first-available behavior.
const caller = (asset?: ClaimAsset) =>
  iPhoneApp() ? { app: true, asset } : {};

export async function inventory(
  signal: AbortSignal,
  asset?: ClaimAsset,
): Promise<number> {
  const info = await request(
    iPhoneApp()
      ? "status?app=true" + (asset ? "&asset=" + asset : "")
      : "status",
    signal,
  );
  if (
    info?.chainId !== sepolia.chainId ||
    info.pool?.toLowerCase() !== pool ||
    !Number.isSafeInteger(info.remaining) ||
    info.remaining < 0
  )
    throw new Unavailable();
  return info.remaining;
}

export function payment(input: string) {
  try {
    const hash = paymentLinkFragment(input);
    if (!hash?.startsWith("#claim=")) return;
    const code = hash.slice(7);
    const { file, expiresAt } = decodePaymentLink(code);
    if (
      file.kind !== "link" ||
      file.chainId !== sepolia.chainId ||
      file.pool.toLowerCase() !== pool ||
      !expiresAt ||
      expiresAt <= Date.now()
    )
      return;
    const p = sepolia.sealPool.positions.find(
      (p) => p.id === file.position.toLowerCase(),
    );
    if (!p || !claimAssets.some((asset) => asset === p.symbol)) return;
    const scale = p.decimals + (p.mode === "aave" ? 6 : 0);
    const digits = file.shares.padStart(scale + 1, "0");
    const fraction = digits.slice(-scale).replace(/0+$/, "");
    const amount = digits.slice(0, -scale) + (fraction ? "." + fraction : "");
    return {
      code,
      expiresAt,
      amount,
      symbol: p.symbol,
      aave: p.mode === "aave",
    };
  } catch {
    return;
  }
}

export type Payment = NonNullable<ReturnType<typeof payment>>;
function issued(data: { code: string; expires: number }): Payment {
  const result = payment("#claim=" + data.code);
  if (
    !result ||
    !Number.isSafeInteger(data.expires) ||
    data.expires > result.expiresAt ||
    data.expires <= Date.now()
  )
    throw new Unavailable();
  return { ...result, expiresAt: data.expires };
}

export async function challenge(
  token: string,
  signal: AbortSignal,
  asset?: ClaimAsset,
): Promise<Challenge | Payment> {
  const data = await request("challenge", signal, {
    token,
    ...caller(asset),
  });
  if (data.code) return issued(data);
  if (
    !/^[a-f0-9]{64}$/.test(data.seed) ||
    !Number.isInteger(data.bits) ||
    data.bits < minBits ||
    data.bits > maxBits ||
    !Number.isSafeInteger(data.until)
  )
    throw new Unavailable();
  return data;
}

export async function redeem(
  token: string,
  until: number,
  nonces: number[],
  signal: AbortSignal,
  asset?: ClaimAsset,
) {
  return issued(
    await request("redeem", signal, { token, until, nonces, ...caller(asset) }),
  );
}

/** `forApp` keeps the link for the iPhone app: the public page never counts or gives it out. */
export async function donate(
  code: string,
  forApp: boolean,
  signal: AbortSignal,
) {
  const result = await request("donate", signal, {
    code,
    ...(forApp && { app: true }),
  });
  if (!Number.isSafeInteger(result.expires)) throw new Unavailable();
}
