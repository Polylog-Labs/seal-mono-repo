import { hexlify } from "ethers";
import { xwingPublicKey, type XWingUse } from "@seal-pool/sdk";

/** A real X-Wing public key made from one repeated byte, such as "ab". */
export const testXWingKey = (byte: string, use: XWingUse = "submission") =>
  hexlify(xwingPublicKey(new Uint8Array(32).fill(parseInt(byte, 16)), use));

/** The right length and shape, and unsound: its X25519 half is of low order. */
export const UNSOUND_XWING_KEY = "0x" + "00".repeat(1216);
