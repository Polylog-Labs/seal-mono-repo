import { expect, it } from "vitest";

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
