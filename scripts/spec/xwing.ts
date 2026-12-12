/** X-Wing (draft-connolly-cfrg-xwing-kem-11) for the vector generator: the only import of the
 * implementation. `nodeDecapsulate` is a second one, on Node's OpenSSL, that checks it. */
import * as crypto from "node:crypto";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

export const EK = 1216;
export const CT = 1120;
const CT_M = 1088;
const LABEL = Buffer.from("5c2e2f2f5e5c", "hex");

export const keygen = (seed: Uint8Array): Uint8Array =>
  ml_kem768_x25519.keygen(seed).publicKey;

/** `eseed` is the ML-KEM message (32 bytes) then the ephemeral X25519 secret (32 bytes). Throws
 * on a key that fails the FIPS 203 section 7.2 check or gives an all-zero X25519 result. */
export function encapsulate(ek: Uint8Array, eseed: Uint8Array) {
  const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(
    ek,
    Uint8Array.from(eseed),
  );
  return { ct: cipherText, ss: sharedSecret };
}

/** Throws on an all-zero X25519 result. */
export const decapsulate = (ct: Uint8Array, seed: Uint8Array): Uint8Array =>
  ml_kem768_x25519.decapsulate(ct, seed);

const shake = (seed: Uint8Array) =>
  crypto.createHash("shake256", { outputLength: 96 }).update(seed).digest();
export const combine = (
  ssM: Uint8Array,
  ssX: Uint8Array,
  ctX: Uint8Array,
  pkX: Uint8Array,
): Uint8Array =>
  crypto
    .createHash("sha3-256")
    .update(Buffer.concat([ssM, ssX, ctX, pkX, LABEL]))
    .digest();

/** ML-KEM-768's half of decapsulation, to build ciphertexts whose X25519 half is degenerate. */
export const mlKemDecapsulate = (ct: Uint8Array, seed: Uint8Array): Uint8Array =>
  ml_kem768.decapsulate(
    ct.subarray(0, CT_M),
    ml_kem768.keygen(Uint8Array.from(shake(seed).subarray(0, 64))).secretKey,
  );

const pkcs8 = (prefix: string, raw: Uint8Array) =>
  crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from(prefix, "hex"), raw]),
    format: "der",
    type: "pkcs8",
  });

/** `node:crypto` runs ML-KEM from Node.js 24.7; `undefined` before. */
type KemDecapsulate = (key: crypto.KeyObject, ct: Uint8Array) => Buffer;
const mlkem = (crypto as unknown as { decapsulate?: KemDecapsulate })
  .decapsulate;
export const nodeHasMlKem = mlkem !== undefined;

function nodeMlKem(ct: Uint8Array, seed: Uint8Array): Uint8Array {
  const dz = shake(seed).subarray(0, 64);
  // PrivateKeyInfo of id-alg-ml-kem-768 (2.16.840.1.101.3.4.4.2) in the seed form.
  return mlkem!(
    pkcs8("3054020100300b060960864801650304040204428040", dz),
    ct.subarray(0, CT_M),
  );
}

export function nodeDecapsulate(ct: Uint8Array, seed: Uint8Array): Uint8Array {
  const secret = pkcs8(
    "302e020100300506032b656e04220420",
    shake(seed).subarray(64),
  );
  const ctX = ct.subarray(CT_M);
  const point = crypto.createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b656e032100", "hex"),
      ctX,
    ]),
    format: "der",
    type: "spki",
  });
  const pkX = crypto
    .createPublicKey(secret)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const ssX = crypto.diffieHellman({ privateKey: secret, publicKey: point });
  return combine(nodeMlKem(ct, seed), ssX, ctX, pkX);
}
