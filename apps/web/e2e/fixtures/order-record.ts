import { toBeHex, ZeroHash } from "ethers";
import type { IntentRecord, IntentTerms } from "@seal-pool/sdk/stark";
import type { Config } from "../../src/types";

/** An order as stored by the wallet. These fixtures exercise presentation without submitting proofs. */
export function orderRecord(
  config: Config,
  id: string,
  terms: IntentTerms,
): IntentRecord {
  const receivePre = toBeHex(terms.receivePrecommitment, 32);
  return {
    id,
    adapter: config.sealPool!.intentAdapter!,
    receivePre,
    expiresAt: Number(terms.expiresAt),
    nullifiers: [],
    intent: {
      terms: { ...terms, receivePrecommitment: receivePre },
      proof: "0x",
      pv: Array<bigint>(76).fill(0n),
      memoHash: ZeroHash,
      hint: ZeroHash,
    },
  };
}
