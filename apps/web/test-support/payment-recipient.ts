import { randomBytes } from "ethers";
import { xwingPublicKey } from "@seal-pool/sdk";
import vectors from "../../../docs/public/spec/seal-address-vectors.json" with { type: "json" };

/** The vector account's SEAL address (docs/public/spec/seal-address-vectors.json). */
export const VECTOR_ADDRESS: string = vectors.accounts[0].address;
/** The second vector account's SEAL address. */
export const OTHER_VECTOR_ADDRESS: string = vectors.accounts[1].address;

/** A valid synthetic recipient for payment-address display tests. */
export function paymentRecipient() {
  const viewingSecret = randomBytes(32);
  return {
    spendKeyHash: 123n,
    viewingPublicKey: xwingPublicKey(viewingSecret, "viewing"),
    viewingSecret,
  };
}

/** A self-contained synthetic link for navigation and rendering tests. */
export function examplePaymentFile(
  chainId: number,
  pool: string,
  position: string,
) {
  return {
    format: "seal-payment",
    stack: "hash-based",
    chainId,
    pool,
    kind: "link",
    position,
    shares: "25000000",
    commitment: "0x" + "ab".repeat(32),
    pending: {
      recipientPk: "0x" + "11".repeat(32),
      refundPk: "0x" + "22".repeat(32),
      rho: [1, 2, 3, 4, 5, 6, 7],
    },
    linkSk: [7, 8, 9, 10, 11, 12, 13, 14],
  } satisfies import("@seal-pool/sdk/stark").PositionPaymentFile;
}
