import assert from "node:assert/strict";
import { Wallet } from "ethers";

const expected = "0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6";

/** Public checks use the same deployer address without reading a key.
 * The ordinary preflight still checks that the operator can load the signer. */
export function sepoliaDeployer(
  mode: { publicPreflight: boolean; broadcast: boolean; rehearse: boolean },
  readKey: () => string | undefined,
): { address: string; wallet?: Wallet } {
  if (mode.publicPreflight) {
    assert.ok(
      !mode.broadcast && !mode.rehearse,
      "--public-preflight cannot be combined with --broadcast or --rehearse",
    );
    return { address: expected };
  }
  const key = readKey();
  assert.ok(
    key && /^(?:0x)?[0-9a-f]{64}$/i.test(key),
    "Load SEAL_TESTNET_PRIVATE_KEY from the private deployment environment",
  );
  const wallet = new Wallet(key.startsWith("0x") ? key : `0x${key}`);
  if (!mode.rehearse)
    assert.equal(wallet.address, expected, "Unexpected Sepolia deployer");
  return { address: wallet.address, wallet };
}
