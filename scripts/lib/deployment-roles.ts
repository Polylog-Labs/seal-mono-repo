import assert from "node:assert/strict";
import { getAddress } from "ethers";

/** Wallet contract roles must match the named creations recorded by the release. */
export function verifyDeploymentRoles(
  pool: Record<string, string>,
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
  for (const [field, name] of Object.entries(roles))
    assert.equal(
      contracts.get(getAddress(pool[field]))?.name,
      name,
      "Wrong deployed contract for " + field,
    );
  const names = new Set(Array.from(contracts.values(), (entry) => entry.name));
  for (const name of [
    "TransactP100TData",
    "ConsolidateP100TData",
    "RootTransact16P100Data0",
    "RootTransact16P100Data1",
    "RootTransact16P100Data2",
  ])
    assert.ok(names.has(name), "Missing verifier data contract " + name);
  return Object.fromEntries(
    Object.keys(roles).map((field) => [field, getAddress(pool[field])]),
  ) as Record<keyof typeof roles, string>;
}
