/**
 * Private Dutch-auction sell orders (`IntentAdapter`, docs/hash-based/SPEC.md §4.3). The owner's
 * proof is an ordinary transact proof: `publicOut = sellShares` of `pubAsset = sellPosition`, paid
 * to the adapter, with `actionHash = intentHash` and `expiry = expiresAt`. The solver submits
 * `Intent { terms, proof, pv, memoHash, hint }`; the fill deposits the owner's credit to
 * `receivePrecommitment`, which the wallet derives from the proof's first nullifier
 * (`credit.rho`), so the words rebuild it.
 *
 * Cancelling needs no signature: spend any input note of the intent elsewhere.
 */
import { AbiCoder, getAddress, id, keccak256 } from "ethers";

/** `keccak256("pq3.intent.dutch")`. */
export const INTENT_DOMAIN = id("pq3.intent.dutch");
export const INTENT_MAX_FEE_BPS = 25n;

/** `IntentTerms`: ten static words, in this order. */
export interface IntentTerms {
  sellPosition: string;
  sellShares: bigint;
  buyPosition: string;
  startAmount: bigint;
  endAmount: bigint;
  auctionStart: bigint;
  auctionEnd: bigint;
  expiresAt: bigint;
  receivePrecommitment: string;
  nonce: string;
}
/** `Intent`, as `IntentAdapter.fill` and `validate` take it. */
export interface Intent {
  terms: IntentTerms;
  proof: string;
  /** The proof's 124 public values. */
  pv: bigint[];
  memoHash: string;
  hint: string;
}

const TERMS_TYPE =
  "tuple(uint256 sellPosition,uint128 sellShares,uint256 buyPosition,uint128 startAmount,uint128 endAmount,uint64 auctionStart,uint64 auctionEnd,uint64 expiresAt,bytes32 receivePrecommitment,bytes32 nonce)";
const coder = AbiCoder.defaultAbiCoder();
const UINT128 = 1n << 128n;
const UINT64 = 1n << 64n;

/** The adapter's admission checks that need no chain read (`_check`). */
export function validateIntentTerms(t: IntentTerms, now?: bigint) {
  const fail = (why: string) => {
    throw new Error(`Invalid intent: ${why}`);
  };
  for (const v of [t.sellShares, t.startAmount, t.endAmount])
    if (v < 0n || v >= UINT128) fail("an amount out of range");
  for (const v of [t.auctionStart, t.auctionEnd, t.expiresAt])
    if (v < 0n || v >= UINT64) fail("a time out of range");
  if (t.sellShares === 0n) fail("nothing to sell");
  if (t.endAmount === 0n) fail("no floor");
  if (t.startAmount < t.endAmount) fail("the start is below the floor");
  if (!(t.auctionStart <= t.auctionEnd && t.auctionEnd <= t.expiresAt))
    fail("the auction runs past the expiry");
  if (BigInt(t.sellPosition) === BigInt(t.buyPosition))
    fail("it sells and buys one position");
  if (BigInt(t.receivePrecommitment) === 0n) fail("no receiving precommitment");
  if (now !== undefined && now > t.expiresAt) fail("it expired");
}

/** `intentHash = keccak256(abi.encode(INTENT_DOMAIN, chainId, adapter, terms))`. */
export function intentHash(
  chainId: bigint,
  adapter: string,
  terms: IntentTerms,
): string {
  return keccak256(
    coder.encode(
      ["bytes32", "uint256", "address", TERMS_TYPE],
      [INTENT_DOMAIN, chainId, getAddress(adapter), termsTuple(terms)],
    ),
  );
}

function termsTuple(t: IntentTerms) {
  return [
    BigInt(t.sellPosition),
    t.sellShares,
    BigInt(t.buyPosition),
    t.startAmount,
    t.endAmount,
    t.auctionStart,
    t.auctionEnd,
    t.expiresAt,
    t.receivePrecommitment,
    t.nonce,
  ];
}

/** The ABI value of an intent for `IntentAdapter.fill` / `validate`. */
export function intentTuple(intent: Intent) {
  if (intent.pv.length !== 124)
    throw new Error("An intent has 124 public values");
  return [
    termsTuple(intent.terms),
    intent.proof,
    intent.pv,
    intent.memoHash,
    intent.hint,
  ];
}

/** The buy amount at `time`: the Dutch auction, rounded in the owner's favour. */
export function intentAmountAt(terms: IntentTerms, time: bigint) {
  if (time <= terms.auctionStart) return terms.startAmount;
  if (time >= terms.auctionEnd) return terms.endAmount;
  const drop =
    ((terms.startAmount - terms.endAmount) * (time - terms.auctionStart)) /
    (terms.auctionEnd - terms.auctionStart);
  return terms.startAmount - drop;
}

/** The fill fee on top of the owner's credit (`owed`, §4.9). */
export function intentFee(credit: bigint, feeBps: bigint) {
  if (feeBps < 0n || feeBps > INTENT_MAX_FEE_BPS)
    throw new Error("Fee too high");
  return (credit * feeBps) / 10_000n;
}

/** An intent as JSON: integers as decimal strings. */
export interface WireIntent {
  terms: Record<keyof IntentTerms, string>;
  proof: string;
  pv: string[];
  memoHash: string;
  hint: string;
}
export function intentToWire(intent: Intent): WireIntent {
  const t = intent.terms;
  return {
    terms: {
      sellPosition: t.sellPosition,
      sellShares: t.sellShares.toString(),
      buyPosition: t.buyPosition,
      startAmount: t.startAmount.toString(),
      endAmount: t.endAmount.toString(),
      auctionStart: t.auctionStart.toString(),
      auctionEnd: t.auctionEnd.toString(),
      expiresAt: t.expiresAt.toString(),
      receivePrecommitment: t.receivePrecommitment,
      nonce: t.nonce,
    },
    proof: intent.proof,
    pv: intent.pv.map(String),
    memoHash: intent.memoHash,
    hint: intent.hint,
  };
}
export function intentFromWire(wire: WireIntent): Intent {
  const t = wire.terms;
  const intent: Intent = {
    terms: {
      sellPosition: t.sellPosition,
      sellShares: BigInt(t.sellShares),
      buyPosition: t.buyPosition,
      startAmount: BigInt(t.startAmount),
      endAmount: BigInt(t.endAmount),
      auctionStart: BigInt(t.auctionStart),
      auctionEnd: BigInt(t.auctionEnd),
      expiresAt: BigInt(t.expiresAt),
      receivePrecommitment: t.receivePrecommitment,
      nonce: t.nonce,
    },
    proof: wire.proof,
    pv: wire.pv.map(BigInt),
    memoHash: wire.memoHash,
    hint: wire.hint,
  };
  validateIntentTerms(intent.terms);
  if (intent.pv.length !== 124)
    throw new Error("An intent has 124 public values");
  return intent;
}
