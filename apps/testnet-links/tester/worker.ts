import { sha256 } from "@noble/hashes/sha2.js";
import {
  maxBits,
  minBits,
  parts,
  passes,
  puzzle,
  type Challenge,
} from "../work.ts";

self.onmessage = ({ data }: MessageEvent<Challenge>) => {
  const { seed, bits, until } = data;
  if (!Number.isInteger(bits) || bits < minBits || bits > maxBits)
    throw new Error("Bad work size");
  const bytes = puzzle(seed);
  const view = new DataView(bytes.buffer);
  const nonces: number[] = [];
  for (let part = 0; part < parts; part++) {
    bytes[32] = part;
    for (let i = 0; i <= 0xffff_ffff; i++) {
      if ((i & 4095) === 0 && Date.now() >= until) throw new Error("Expired");
      view.setUint32(33, i);
      if (!passes(sha256(bytes), bits)) continue;
      nonces.push(i);
      postMessage({ done: nonces.length });
      break;
    }
  }
  postMessage({ nonces });
};
