/**
 * Private RFQ (`RfqAdapter`, docs/hash-based/SPEC.md §4.4). Each party proves one leg: an ordinary
 * transact proof whose output 0 is the note for the counterparty, built from the counterparty's
 * precommitment. A note is named by who receives it: `makerNote` (the taker leg's output 0) pays
 * the maker, `takerNote` (the maker leg's output 0) pays the taker. Both legs bind
 * `tradeHash = keccak256(abi.encode(RFQ_DOMAIN, chainId, adapter, makerNote, takerNote, deadline,
 * nonce))` as their `actionHash`, with the adapter as recipient and `expiry = deadline`.
 *
 * The quote and message exchange between the parties is the relayer's (#557, #558).
 */
import { AbiCoder, ZeroAddress, getAddress, id, keccak256 } from "ethers";

/** `keccak256("pq3.rfq")`. */
export const RFQ_DOMAIN = id("pq3.rfq");

/**
 * The `credit.rho` indices a rebuild tries for an RFQ leg (`seal_core::keys::RFQ_DESKS`,
 * docs/hash-based/SPEC.md §4.4). Index 0 is the owner an intent's credit uses, so `rfqReceive`
 * gives desks indices 1 to `RFQ_DESKS - 1` of the leg's first input, each once, and one trade asks
 * at most that many desks.
 */
export const RFQ_DESKS = 8;

/** `RfqAdapter.Terms`. */
export interface RfqTerms {
  makerNote: string;
  takerNote: string;
  deadline: bigint;
  nonce: string;
}
/** `RfqAdapter.Leg`. */
export interface RfqLeg {
  proof: string;
  /** The proof's 76 public values. */
  pv: bigint[];
  relayer: string;
  fee: bigint;
  memoHash: string;
  hint: string;
}

const coder = AbiCoder.defaultAbiCoder();
export const RFQ_LEG_TYPE =
  "tuple(bytes proof,uint256[76] pv,address relayer,uint256 fee,bytes32 memoHash,bytes32 hint)";
export const RFQ_TERMS_TYPE =
  "tuple(bytes32 makerNote,bytes32 takerNote,uint256 deadline,bytes32 nonce)";

export function rfqTradeHash(
  chainId: bigint,
  adapter: string,
  terms: RfqTerms,
) {
  return keccak256(
    coder.encode(
      [
        "bytes32",
        "uint256",
        "address",
        "bytes32",
        "bytes32",
        "uint256",
        "bytes32",
      ],
      [
        RFQ_DOMAIN,
        chainId,
        getAddress(adapter),
        terms.makerNote,
        terms.takerNote,
        terms.deadline,
        terms.nonce,
      ],
    ),
  );
}

export function rfqLegTuple(leg: RfqLeg) {
  if (leg.pv.length !== 76) throw new Error("A leg has 76 public values");
  return [leg.proof, leg.pv, leg.relayer, leg.fee, leg.memoHash, leg.hint];
}
export function rfqTermsTuple(terms: RfqTerms) {
  return [terms.makerNote, terms.takerNote, terms.deadline, terms.nonce];
}

/** A leg ABI-encoded, as seal-cli's `rfq leg` prints it (`data`). */
export function rfqLegData(leg: RfqLeg) {
  return coder.encode([RFQ_LEG_TYPE], [rfqLegTuple(leg)]);
}

/** Output 0 of a leg's public values: the note it pays the counterparty. */
export function legPays(pv: readonly (bigint | number)[]) {
  return pvDigest(pv, 24);
}
/** Input `k`'s nullifier in a transact proof's public values. */
export function pvNullifier(pv: readonly (bigint | number)[], k: 0 | 1) {
  return pvDigest(pv, 8 + 8 * k);
}
/** A digest of eight 32-bit limbs at `at`, limb 0 in the top bits (SPEC §0.3). */
export function pvDigest(pv: readonly (bigint | number)[], at: number) {
  let out = "0x";
  for (let i = 0; i < 8; i++)
    out += BigInt(pv[at + i])
      .toString(16)
      .padStart(8, "0");
  return out;
}

/** The checks a counterparty runs on a leg before settling with it. */
export function checkRfqLeg(
  leg: RfqLeg,
  expected: { pays: string; relayer?: string },
) {
  if (leg.pv.length !== 76) throw new Error("A leg has 76 public values");
  if (legPays(leg.pv) !== expected.pays.toLowerCase())
    throw new Error("The leg pays another note");
  if (getAddress(leg.relayer) !== getAddress(expected.relayer ?? ZeroAddress))
    throw new Error("The leg names another relayer");
}
