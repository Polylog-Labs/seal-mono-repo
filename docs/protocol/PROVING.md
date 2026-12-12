# Proof generation

The wallet builds the witness locally and sends it to a Web Worker. The worker uses the released WebAssembly prover. The release manifest pins the single-threaded and threaded artifacts. The wallet loads the threaded runtime when the page is cross-origin isolated. On pages that prove, it loads the runtime in a worker while the page is idle, so a proof starts on a warm worker. When a proof runs on one thread, the proof screen says why: no cross-origin isolation, no shared memory, too few cores, or a threaded worker that timed out or failed. A threaded failure is remembered until the page reloads.

The [protocol specification](../hash-based/SPEC.md) defines the public values and proof encoding. Run `just check-stark-prover` to verify the [release files](../../releases/prover/seal-wasm/) and `just hb-test-prover-browser` to exercise browser proving and EVM settlement.
