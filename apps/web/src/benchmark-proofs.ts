import { keccak256, toUtf8Bytes } from "ethers";
import type { Progress } from "./types";
import {
  loadHelpers,
  proveConsolidate,
  proveTransact,
  type NoteFile,
  type StarkProgress,
  type TransactWitness,
} from "./stark-prover";

export const BENCHMARK_COUNTS = [1, 2, 4, 8] as const;
export const BENCHMARK_ACTIONS = [
  "Send",
  "Claim",
  "Reclaim",
  "Combine",
  "Withdraw",
  "Swap",
  "Pay",
] as const;
export type BenchmarkAction = (typeof BENCHMARK_ACTIONS)[number];
export type BenchmarkNoteCount = (typeof BENCHMARK_COUNTS)[number];

// Public synthetic inputs. The benchmark never opens a wallet or reads chain state.
const words = "abandon ".repeat(23) + "art";
const chainId = 31337;
const pool = "0x0000000000000000000000000000000000000001";
const position = "0x" + "00".repeat(32);
const recipient = "0x0000000000000000000000000000000000000002";

export async function runBenchmarkProof(
  action: BenchmarkAction,
  count: BenchmarkNoteCount,
  progress: Progress,
  signal: AbortSignal,
  deadline = BigInt(Math.floor(Date.now() / 1000) + 3600),
  executor = recipient,
) {
  if (count > (action === "Combine" ? 8 : 2))
    throw new Error("Too many notes for this proof");
  signal.throwIfAborted();
  const helpers = await loadHelpers(signal);
  signal.throwIfAborted();
  const owner = helpers.depositNote(words, BigInt(chainId), pool);
  const pk = helpers.accountPk(words);
  const pending = action === "Claim" || action === "Reclaim";
  const inputs: NoteFile[] = [];
  const leaves: string[] = [];
  for (let i = 0; i < count; i++) {
    const blind = [1, 2, 3, 4, 5, 6, i + 1];
    const pre = pending
      ? helpers.pendPre(pk, pk, blind)
      : helpers.precommitment(pk, blind);
    const cm = helpers.noteCommitment(position, "100", pre);
    inputs.push({
      sk: owner.sk,
      blind,
      position,
      shares: "100",
      cm,
      ...(pending ? { recipientPk: pk, refundPk: pk, rho: blind } : {}),
    });
    leaves.push(i + " " + cm);
  }
  const witness: TransactWitness = {
    chainId,
    pool,
    expiry: Number(deadline),
    in: inputs,
    inIndex: inputs.map((_, i) => i),
    leaves,
  };
  if (action === "Withdraw" || action === "Swap") {
    witness.publicOut = "50";
    witness.recipient = executor;
    if (action === "Swap")
      witness.actionHash = keccak256(toUtf8Bytes("SEAL browser benchmark"));
  } else if (action === "Send" || action === "Pay") {
    witness.toShares = "50";
    witness.toPre = helpers.precommitment(pk, [7, 6, 5, 4, 3, 2, 1]);
  }
  if (action === "Reclaim") witness.refund = true;
  const report: StarkProgress = (message, timing) => progress(message, timing);
  const started = performance.now();
  const run =
    action === "Combine"
      ? await proveConsolidate(witness, report, signal)
      : await proveTransact(witness, report, signal);
  const proof = run.result;
  const verified =
    action === "Combine"
      ? helpers.verifyConsolidate(proof.proof, proof.publicValues)
      : helpers.verifyTransact(proof.proof, proof.publicValues);
  if (!verified) throw new Error("Browser proof verification failed");
  return {
    proof,
    milliseconds: performance.now() - started,
    computeMilliseconds: run.ms,
    memoryBytes: run.memoryBytes,
    threads: run.threads,
    singleThreadReason: run.singleThreadReason,
  };
}
