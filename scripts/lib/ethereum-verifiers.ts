import assert from "node:assert/strict";
import { Contract, getAddress, type ContractRunner } from "ethers";

// The public immutables linking the pool to its direct and recursive verification programs.
const links = {
  SealPool: {
    hasher: "Poseidon1KB16",
    verifier: "TransactVerifierP100T",
    consolidateVerifier: "ConsolidateVerifierP100T",
    rootVerifier: "BatchSettlement",
  },
  TransactVerifierP100T: {
    DATA: "TransactP100TData",
    OOD: "TransactConstraintsP100T",
  },
  ConsolidateVerifierP100T: {
    DATA: "ConsolidateP100TData",
    OOD: "ConsolidateConstraintsP100T",
  },
  BatchSettlement: { aggregateVerifier: "RootVerifierTransact16P100" },
  RootVerifierTransact16P100: {
    DATA0: "RootTransact16P100Data0",
    DATA1: "RootTransact16P100Data1",
    DATA2: "RootTransact16P100Data2",
  },
};

export async function verifyEthereumVerifierWiring(
  rpc: ContractRunner,
  block: number,
  pool: string,
  contracts: readonly { name: string; address: string }[],
) {
  const addresses = new Map<string, string>();
  for (const { name, address } of contracts) {
    assert.ok(
      !addresses.has(name),
      "Duplicate deployed contract name: " + name,
    );
    addresses.set(name, getAddress(address));
  }
  assert.equal(
    addresses.get("SealPool"),
    getAddress(pool),
    "Wrong pool in deployment receipts",
  );
  for (const [name, getters] of Object.entries(links)) {
    const address = addresses.get(name);
    assert.ok(address, "Missing deployed verifier role: " + name);
    const contract = new Contract(
      address,
      Object.keys(getters).map(
        (getter) => `function ${getter}() view returns (address)`,
      ),
      rpc,
    );
    for (const [getter, target] of Object.entries(getters)) {
      const expected = addresses.get(target);
      assert.ok(expected, "Missing deployed verifier role: " + target);
      assert.equal(
        await contract[getter]({ blockTag: block }),
        expected,
        `Verifier wiring mismatch: ${name}.${getter} must point to ${target}`,
      );
    }
  }
}
