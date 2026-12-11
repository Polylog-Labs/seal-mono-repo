/** Types for the vendored hash-wasm Argon2id excerpt (see hash-wasm-argon2.js). */
export function argon2id(options: {
  password: Uint8Array;
  salt: Uint8Array;
  parallelism: number;
  iterations: number;
  /** KiB */
  memorySize: number;
  hashLength: number;
  outputType: "binary";
}): Promise<Uint8Array>;
