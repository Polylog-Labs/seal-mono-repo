import { expect, it } from "vitest";

it("reports the relayer's current order minimum for this pair", async () => {
  const { errorText, viaRelayer } = await import("./errors");
  const refusal = (reason: string, minimumUsd: string) =>
    viaRelayer(async () => {
      throw Object.assign(new Error("intent_too_small"), {
        status: 422,
        body: { error: "intent_too_small", reason, minimumUsd },
      });
    }).catch(errorText);
  expect(await refusal("below_minimum", "1")).toBe(
    "This relayer currently requires an order of at least $1 for this pair.",
  );
  expect(await refusal("pair_busy", "8")).toContain("$8");
  expect(await refusal("pair_busy", "8.00 or visit a link")).toBe(
    "This order is below the relayer’s minimum for this pair.",
  );
});

it("preserves service failure reasons and distinguishes rejection from uncertain execution", async () => {
  const { IntentServiceRequestError } = await import("./relay-queue");
  const { errorText } = await import("./errors");
  const rejected = new IntentServiceRequestError(
    "simulation_failed",
    422,
    "InvalidProof",
  );
  expect(rejected.definitelyRejected).toBe(true);
  expect(errorText(rejected)).toContain("InvalidProof");
  const reserved = new IntentServiceRequestError("inputs_reserved", 409);
  expect(reserved.definitelyRejected).toBe(true);
  expect(reserved.message).toContain("Resume that intent");
  expect(reserved.message).toContain("was not accepted");
  for (const [code, status] of [
    ["rpc_unavailable", 503],
    ["recovery_storage_unavailable", 503],
    ["submission_conflict", 409],
    ["execution_response_timeout", 504],
  ] as const) {
    const error = new IntentServiceRequestError(code, status);
    expect(error.definitelyRejected).toBe(false);
    expect(errorText(error)).toBe(error.message);
  }
});

it("explains uncertain broadcast without claiming a rejection", async () => {
  const { intentServiceError } = await import("./relay-queue");
  expect(intentServiceError("broadcast_pending", "fallback")).toContain(
    "without changing your signed action",
  );
  expect(intentServiceError("executor_nonce_gap", "fallback")).toContain(
    "recovering an earlier transaction",
  );
  expect(intentServiceError("executor_nonce_consumed", "fallback")).toContain(
    "checking which transaction confirmed",
  );
});
