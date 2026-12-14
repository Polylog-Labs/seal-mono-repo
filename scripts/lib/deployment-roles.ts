import assert from "node:assert/strict";
import { getAddress } from "ethers";

/** Wallet contract roles must match the named creations recorded by the release. */
export function verifyDeploymentRoles(
  pool: Record<string, unknown>,
  contracts: ReadonlyMap<string, { name?: string }>,
) {
  const roles = {
    pool: "SealPool",
    hasher: "Poseidon1KB16",
    transactVerifier: "TransactVerifierP100T",
    transactStage: "TransactConstraintsP100T",
    consolidateVerifier: "ConsolidateVerifierP100T",
    consolidateStage: "ConsolidateConstraintsP100T",
    aggregateVerifier: "RootVerifierTransact16P100",
    rootVerifier: "BatchSettlement",
    batchSettlement: "BatchSettlement",
    intentAdapter: "IntentAdapter",
    rfqAdapter: "RfqAdapter",
    depositAdapter: "DepositAdapter",
    convertAdapter: "ConvertAdapter",
    callAdapter: "CallAdapter",
    routeSolver: "SealRouteSolver",
    depositAddressFactory: "SealDepositAddressFactory",
    depositAddressImplementation: "SealDepositAddress",
  };
  const checked = {} as Record<keyof typeof roles, string>;
  for (const field of Object.keys(roles) as (keyof typeof roles)[]) {
    const value = pool[field];
    assert.ok(
      typeof value === "string",
      "Missing deployment address for " + field,
    );
    const address = getAddress(value);
    assert.equal(
      contracts.get(address)?.name,
      roles[field],
      "Wrong deployed contract for " + field,
    );
    checked[field] = address;
  }
  const names = new Set(Array.from(contracts.values(), (entry) => entry.name));
  for (const name of [
    "TransactP100TData",
    "ConsolidateP100TData",
    "RootTransact16P100Data0",
    "RootTransact16P100Data1",
    "RootTransact16P100Data2",
  ])
    assert.ok(names.has(name), "Missing verifier data contract " + name);
  return checked;
}
