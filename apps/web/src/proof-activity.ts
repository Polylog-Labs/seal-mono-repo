/**
 * Whether a proof is running on this page (stark-prover.ts counts them), for code that must not
 * interrupt one, such as the reload into a new release (stale-release.ts). No imports: main.tsx
 * loads this before the account code.
 */
let running = 0;

export function proofStarted() {
  running++;
}
export function proofEnded() {
  running = Math.max(0, running - 1);
}
export function proofRunning() {
  return running > 0;
}
