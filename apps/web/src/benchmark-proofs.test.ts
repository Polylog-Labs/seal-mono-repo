import { beforeEach, expect, it, vi } from "vitest";
import { runBenchmarkProof } from "./benchmark-proofs";
import { proveTransact, proveConsolidate } from "./stark-prover";

const { helpers, proof } = vi.hoisted(() => ({
  helpers: {
    accountPk: () => "pk",
    depositNote: () => ({ sk: Array(8).fill(1) }),
    pendPre: (_r: string, _s: string, rho: number[]) => "pending-" + rho.at(-1),
    precommitment: (_p: string, blind: number[]) => "note-" + blind.at(-1),
    noteCommitment: (_p: string, _s: string, pre: string) => pre,
    verifyTransact: vi.fn(),
    verifyConsolidate: vi.fn(),
  },
  proof: { result: { proof: "0x01", publicValues: [1] }, threads: 1, ms: 2 },
}));
vi.mock("./stark-prover", () => ({
  loadHelpers: async () => helpers,
  proveTransact: vi.fn(async () => proof),
  proveConsolidate: vi.fn(async () => proof),
}));
beforeEach(() => {
  vi.clearAllMocks();
  helpers.verifyTransact.mockReturnValue(true);
  helpers.verifyConsolidate.mockReturnValue(true);
});
const measure = (
  action: Parameters<typeof runBenchmarkProof>[0],
  count: 1 | 2 | 4 | 8,
) => runBenchmarkProof(action, count, () => {}, new AbortController().signal);
it("proves and verifies an eight-note consolidation on one position", async () => {
  const run = await measure("Combine", 8);
  const witness = vi.mocked(proveConsolidate).mock.calls[0][0];
  expect(witness).toHaveProperty(
    "leaves",
    Array.from({ length: 8 }, (_, i) => i + " note-" + (i + 1)),
  );
  expect(helpers.verifyConsolidate).toHaveBeenCalledWith("0x01", [1]);
  expect(run.proof).toEqual(proof.result);
});
it("rejects counts above the transact capacity", async () => {
  await expect(measure("Withdraw", 4)).rejects.toThrow(/Too many notes/);
  expect(proveTransact).not.toHaveBeenCalled();
});
it("selects a pending input for refunds and propagates verification failures", async () => {
  helpers.verifyTransact.mockReturnValue(false);
  await expect(measure("Reclaim", 2)).rejects.toThrow(/verification failed/);
  expect(vi.mocked(proveTransact).mock.calls[0][0]).toMatchObject({
    refund: true,
    leaves: ["0 pending-1", "1 pending-2"],
  });
});
