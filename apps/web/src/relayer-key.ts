/** A relayer's X-Wing submission or fee viewing key: 1,216 bytes as 0x and lowercase hex. */
export const isRelayerKey = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-f]{2432}$/.test(value);

/** The whole key check (docs/protocol/SPEC.md 4.5), where a relayer's answer is read. The SDK loads
 * only then: configuration is checked before anything else of the app has. */
export async function isSoundRelayerKey(value: unknown): Promise<boolean> {
  if (!isRelayerKey(value)) return false;
  const { parseXWingPublicKey } = await import("@seal-pool/sdk");
  try {
    parseXWingPublicKey(value, "0x");
    return true;
  } catch {
    return false;
  }
}
