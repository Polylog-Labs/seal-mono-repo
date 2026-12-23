import { getAddress, keccak256, toUtf8Bytes, verifyTypedData } from "ethers";

const domain = { name: "SEAL Relayer", version: "1" };

/** Check both the executor's certificate and the relayer's signed JSON.
 * Keep the original property order, including the empty signature field. */
export function signedRelayerQuote(
  info: {
    relayer: string;
    submissionKey?: string;
    quoteSigner?: { address: string; certificate: string };
  },
  key: string | undefined,
  quote: { executor: string; signature?: string },
) {
  const attestation = info.quoteSigner;
  if (!key || info.submissionKey !== key || !attestation || !quote.signature)
    return false;
  try {
    const executor = getAddress(info.relayer);
    return (
      getAddress(quote.executor) === executor &&
      verifyTypedData(
        domain,
        {
          QuoteSigner: [
            { name: "executor", type: "address" },
            { name: "signer", type: "address" },
          ],
        },
        { executor, signer: attestation.address },
        attestation.certificate,
      ) === executor &&
      verifyTypedData(
        domain,
        { Quote: [{ name: "quote", type: "bytes32" }] },
        {
          quote: keccak256(
            toUtf8Bytes(JSON.stringify({ ...quote, signature: "" })),
          ),
        },
        quote.signature,
      ) === getAddress(attestation.address)
    );
  } catch {
    return false;
  }
}
