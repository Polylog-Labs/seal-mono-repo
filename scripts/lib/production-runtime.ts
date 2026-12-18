/** Reconstruct the exact runtime of every creation from the pinned build, before signing. */
import assert from "node:assert/strict";
import {
  TypedDataEncoder,
  getBytes,
  getCreateAddress,
  keccak256,
  toBeHex,
  zeroPadValue,
  type JsonRpcProvider,
  type TransactionReceipt,
} from "ethers";
import { children, constructors } from "../release/ethereum-creations.ts";
import { retry } from "./deploy-chain.ts";
import { MAX_RUNTIME_BYTES } from "./seal-deployment.ts";
import { readSealCreation, type SealArtifact } from "./seal-artifacts.ts";
import { readVerifierData } from "./ethereum-creations.ts";
import type { ProductionProfile } from "./production-profile.ts";

/** Solc identifies immutable values by AST id. Do not mask those bytes out of the comparison. */
export function immutableRuntimeHash(
  name: string,
  artifact: SealArtifact,
  values: Record<string, string>,
) {
  const code = getBytes(artifact.deployedBytecode.object);
  const immutable =
    artifact.ast.nodes
      ?.find((n) => n.name === name)
      ?.nodes?.filter((n) => n.mutability === "immutable") ?? [];
  const refs = artifact.deployedBytecode.immutableReferences ?? {};
  assert.deepEqual(
    immutable.map((n) => n.name).sort(),
    Object.keys(values).sort(),
    name + " immutable names",
  );
  // Forge may attach a different compiler profile's AST to this artifact.
  // As in compiled_runtime.py only a single uniform ID shift is permitted.
  const ids = Object.keys(refs)
    .map(Number)
    .sort((a, b) => a - b);
  immutable.sort((a, b) => a.id - b.id);
  assert.equal(ids.length, immutable.length, name + " immutable count");
  const shift = ids.length ? immutable[0].id - ids[0] : 0;
  assert.deepEqual(
    immutable.map((n) => n.id - shift),
    ids,
    name + " immutable layout",
  );
  assert.ok(
    code.length > 0 && code.length <= MAX_RUNTIME_BYTES,
    name + " invalid runtime size",
  );
  for (const field of immutable) {
    const offsets = refs[field.id - shift];
    assert.ok(offsets.length > 0, name + " missing immutable");
    const word = getBytes(zeroPadValue(values[field.name], 32));
    for (const { start, length } of offsets) {
      assert.ok(
        length === 32 &&
          Number.isSafeInteger(start) &&
          start >= 0 &&
          start + length <= code.length,
        name + " bad immutable offset",
      );
      code.set(word, start);
    }
  }
  return keccak256(code);
}

export async function expectedCreations(
  root: string,
  artifacts: ReadonlyMap<string, SealArtifact>,
  target: ProductionProfile,
  deployer: string,
  firstNonce: number,
) {
  const tables = await readVerifierData(root);
  const addresses = new Map<string, string>();
  const at = (name: string) => {
    const address = addresses.get(name);
    assert.ok(address, "Missing planned deployment: " + name);
    return address;
  };
  let nonce = firstNonce;
  for (const name of artifacts.keys())
    addresses.set(name, getCreateAddress({ from: deployer, nonce: nonce++ }));
  for (const [child, parent] of Object.entries(children)) {
    addresses.set(child, getCreateAddress({ from: at(parent), nonce: 1 }));
  }
  const args = constructors(at, target);
  assert.deepEqual(
    [...artifacts.keys()],
    Object.keys(args),
    "Wrong production creation order",
  );
  const pool = at("SealPool");
  const { poolManager: POOL_MANAGER, weth, aavePool, chainId } = target;
  const links: Record<string, Record<string, string>> = {
    Poseidon1KB16: {},
    RootVerifierTransact16P100: {
      DATA0: at("RootTransact16P100Data0"),
      DATA1: at("RootTransact16P100Data1"),
      DATA2: at("RootTransact16P100Data2"),
    },
    BatchSettlement: { aggregateVerifier: at("RootVerifierTransact16P100") },
    SealPool: {
      verifier: at("TransactVerifierP100T"),
      hasher: at("Poseidon1KB16"),
      aavePool,
      weth,
      rootVerifier: at("BatchSettlement"),
      consolidateVerifier: at("ConsolidateVerifierP100T"),
      POOL_MANAGER,
    },
    IntentAdapter: { pool, POOL_MANAGER },
    RfqAdapter: { pool },
    DepositAdapter: {
      pool,
      cachedChainId: toBeHex(chainId),
      cachedDomainSeparator: TypedDataEncoder.hashDomain({
        name: "Seal Deposit",
        version: "1",
        chainId,
        verifyingContract: at("DepositAdapter"),
      }),
    },
    CallAdapter: { pool, factory: at("CallAdapter") },
    ConvertAdapter: { pool },
    SealRouteSolver: { adapter: at("IntentAdapter") },
    SealDepositAddressFactory: {
      pool,
      implementation: at("SealDepositAddress"),
    },
    SealDepositAddress: {
      pool,
      factory: at("SealDepositAddressFactory"),
      self: at("SealDepositAddress"),
    },
  };
  for (const prefix of ["Transact", "Consolidate"]) {
    const stage = prefix + "ConstraintsP100T";
    const DATA = at(prefix + "P100TData");
    links[stage] = { DATA };
    links[prefix + "VerifierP100T"] = { DATA, OOD: at(stage) };
  }
  const runtimes = new Map<string, string>();
  for (const [name, address] of addresses) {
    const table = tables.get(name);
    const artifact =
      artifacts.get(name) ?? (await readSealCreation(root, name));
    runtimes.set(
      address,
      table
        ? keccak256(table)
        : immutableRuntimeHash(name, artifact, links[name]),
    );
  }
  return { addresses, at, args, runtimes };
}

export async function verifyCreation(
  rpc: JsonRpcProvider,
  expected: Pick<
    Awaited<ReturnType<typeof expectedCreations>>,
    "at" | "runtimes"
  >,
  name: string,
  receipt: TransactionReceipt,
  hash: string,
  deployer: string,
) {
  const { blockHash, blockNumber, index } = receipt;
  assert.ok(
    receipt.status === 1 &&
      receipt.hash === hash &&
      receipt.from === deployer &&
      receipt.to === null &&
      receipt.contractAddress === expected.at(name),
    name + " creation receipt mismatch",
  );
  const names = [
    name,
    ...Object.entries(children)
      .filter(([, parent]) => parent === name)
      .map(([child]) => child),
  ];
  for (const role of names) {
    const address = expected.at(role);
    const code = await retry(() => rpc.getCode(address, blockNumber));
    assert.equal(
      keccak256(code),
      expected.runtimes.get(address),
      role + " deployed runtime mismatch",
    );
  }
  const canonical = await retry(() => rpc.getBlock(blockNumber));
  assert.ok(
    canonical?.hash === blockHash && canonical.transactions[index] === hash,
    name + " creation block changed",
  );
}
