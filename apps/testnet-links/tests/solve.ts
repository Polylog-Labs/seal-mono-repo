import { sha256 } from "@noble/hashes/sha2.js";
import { parts, passes, puzzle, type Challenge } from "../work.ts";

export function solve(c: Challenge) {
  const bytes = puzzle(c.seed);
  const view = new DataView(bytes.buffer);
  return Array.from({ length: parts }, (_, i) => {
    bytes[32] = i;
    for (let nonce = 0; nonce <= 0xffff_ffff; nonce++) {
      view.setUint32(33, nonce);
      if (passes(sha256(bytes), c.bits)) return nonce;
    }
    throw new Error("No solution");
  });
}
