import { getAddress, id, isHexString } from "ethers";
import {
  rfqTradeHash,
  type RfqLeg,
  type RfqQuote,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const shares = (s: string) =>
  typeof s === "string" && /^[1-9]\d{0,38}$/.test(s) && BigInt(s) < 1n << 128n;
const settledTopic = id("RfqSettled(bytes32,bytes32,bytes32)");

/** Validate an untrusted quote before proving reserves any of the taker's notes. */
export function checkHostedQuote(
  quote: RfqQuote,
  ask: {
    maker: string;
    chainId: bigint;
    adapter: string;
    sellPosition: string;
    buyPosition: string;
    sellShares: bigint;
    receive: string;
  },
  helpers: Pick<StarkHelpers, "noteCommitment">,
  now: number,
) {
  const deadline = Number(quote.deadline);
  const until = Number(quote.validUntil);
  if (
    !quote.quoteId ||
    quote.maker !== ask.maker ||
    getAddress(quote.adapter) !== getAddress(ask.adapter) ||
    BigInt(quote.chainId) !== ask.chainId ||
    !same(quote.sellPosition, ask.sellPosition) ||
    !same(quote.buyPosition, ask.buyPosition) ||
    quote.sellShares !== String(ask.sellShares) ||
    !shares(quote.buyShares) ||
    !same(quote.takerPrecommitment, ask.receive) ||
    !isHexString(quote.makerPrecommitment, 32) ||
    !Number.isSafeInteger(until) ||
    !Number.isSafeInteger(deadline) ||
    until <= now ||
    until > deadline ||
    deadline > now + 600
  )
    throw new Error("The maker returned different or expired trade terms.");
  const makerNote = helpers.noteCommitment(
    ask.sellPosition,
    quote.sellShares,
    quote.makerPrecommitment,
  );
  const takerNote = helpers.noteCommitment(
    ask.buyPosition,
    quote.buyShares,
    ask.receive,
  );
  const hash = rfqTradeHash(ask.chainId, ask.adapter, {
    makerNote,
    takerNote,
    deadline: BigInt(deadline),
    nonce: quote.nonce,
  });
  if (
    !same(makerNote, quote.makerNote) ||
    !same(takerNote, quote.takerNote) ||
    !same(hash, quote.tradeHash)
  )
    throw new Error("The maker returned a different trade commitment.");
}

export function confirmedTrade(
  receipt: {
    status: number | null;
    logs: readonly { address: string; topics: readonly string[] }[];
  } | null,
  adapter: string,
  hash: string,
) {
  return (
    receipt?.status === 1 &&
    receipt.logs.some(
      (log) =>
        same(log.address, adapter) &&
        log.topics[0] === settledTopic &&
        log.topics[1]?.toLowerCase() === hash.toLowerCase(),
    )
  );
}

/** Only the adapter event confirms settlement. A later failure to sync the
 * account cannot undo that receipt or make it safe to submit another trade. */
export async function finishRfqTrade(
  receipt: Parameters<typeof confirmedTrade>[0],
  adapter: string,
  tradeHash: string,
  sync: () => Promise<unknown>,
) {
  if (!confirmedTrade(receipt, adapter, tradeHash))
    throw new Error("The pool has not confirmed this trade.");
  try {
    await sync();
    return { tradeHash, balancePending: false };
  } catch {
    return { tradeHash, balancePending: true };
  }
}

/** The Rust relayer serializes field elements and the fee as decimal strings. */
export function readMakerLeg(value: unknown): RfqLeg {
  if (!value || typeof value !== "object")
    throw new Error("Missing maker leg.");
  const { proof, pv, relayer, fee, memoHash, hint } = value as Record<
    string,
    unknown
  >;
  if (
    typeof proof !== "string" ||
    !isHexString(proof) ||
    !Array.isArray(pv) ||
    pv.length !== 124 ||
    !pv.every(
      (x, index) =>
        typeof x === "string" &&
        /^\d{1,10}$/.test(x) &&
        BigInt(x) < (index < 96 ? 65536n : 2130706433n),
    ) ||
    typeof relayer !== "string" ||
    fee !== "0" ||
    typeof memoHash !== "string" ||
    !isHexString(memoHash, 32) ||
    typeof hint !== "string" ||
    !isHexString(hint, 32)
  )
    throw new Error("Invalid maker leg.");
  return {
    proof,
    pv: pv.map(BigInt),
    relayer: getAddress(relayer),
    fee: 0n,
    memoHash,
    hint,
  };
}
