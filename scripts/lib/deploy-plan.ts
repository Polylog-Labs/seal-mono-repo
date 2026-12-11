/**
 * Building blocks for deterministic deployment plans: CREATE address
 * prediction, library linking, size limits, a stable digest, and Safe
 * Transaction Builder batches for calls only a multisig may make.
 *
 * A plan is the exact list of transactions a deployer will sign, fixed before
 * anything is sent. Every address in it is predicted from the deployer and its
 * nonces, so libraries are linked and constructors wired before any of them
 * exist, and the same inputs always produce the same bytes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getAddress, getCreateAddress, keccak256, toUtf8Bytes } from "ethers";

/** EIP-170: deployed runtime code. */
export const EIP170_RUNTIME_LIMIT = 24_576;
/** EIP-3860: initcode, including constructor arguments. */
export const EIP3860_INITCODE_LIMIT = 49_152;

export type LinkReferences = Record<
  string,
  Record<string, { start: number; length: number }[]>
>;

export type Artifact = {
  abi: any[];
  bytecode: { object: string; linkReferences?: LinkReferences };
  deployedBytecode: { object: string };
  metadata?: any;
};

export const bytesOf = (hex: string) => (hex.length - 2) / 2;

export function predictCreateAddress(from: string, nonce: number | bigint) {
  assert.ok(BigInt(nonce) >= 0n, "Negative nonce");
  return getAddress(getCreateAddress({ from, nonce }));
}

/** Library names an artifact links, sorted so linking order is stable. */
export function linkedLibraries(references: LinkReferences = {}) {
  return [
    ...new Set(
      Object.values(references).flatMap((names) => Object.keys(names)),
    ),
  ].sort();
}

/** Replaces every library placeholder; a missing library is an error, never a zero address. */
export function linkBytecode(
  bytecode: string,
  references: LinkReferences = {},
  libraries: Record<string, string>,
) {
  let code = bytecode.replace(/^0x/, "");
  for (const names of Object.values(references))
    for (const [library, locations] of Object.entries(names)) {
      const address = libraries[library];
      assert.ok(address, `Library ${library} has no planned address`);
      const hex = getAddress(address).slice(2).toLowerCase();
      for (const { start, length } of locations) {
        assert.equal(length, 20, `${library}: unexpected link length`);
        code =
          code.slice(0, start * 2) + hex + code.slice((start + length) * 2);
      }
    }
  assert.ok(!code.includes("__$"), "Unlinked library placeholder remains");
  assert.match(code, /^[0-9a-f]*$/i, "Bytecode is not hex after linking");
  return `0x${code}`;
}

/** EIP-170 and EIP-3860 problems for one contract. */
export function sizeProblems(
  name: string,
  { initcode, runtime }: { initcode?: string; runtime?: string },
) {
  const problems: string[] = [];
  if (initcode !== undefined && bytesOf(initcode) > EIP3860_INITCODE_LIMIT)
    problems.push(
      `${name}: initcode is ${bytesOf(initcode)} bytes, above the EIP-3860 limit of ${EIP3860_INITCODE_LIMIT}`,
    );
  if (runtime !== undefined && bytesOf(runtime) > EIP170_RUNTIME_LIMIT)
    problems.push(
      `${name}: runtime is ${bytesOf(runtime)} bytes, above the EIP-170 limit of ${EIP170_RUNTIME_LIMIT}`,
    );
  return problems;
}

/** JSON with sorted keys and bigints as decimal strings: the same value always serializes alike. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return item.toString();
    if (item && typeof item === "object" && !Array.isArray(item))
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .filter((key) => item[key] !== undefined)
          .map((key) => [key, item[key]]),
      );
    return item;
  });
}

export const sha256Hex = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** `0x` + SHA-256 of the canonical JSON of `body`. */
export const digestOf = (body: unknown) =>
  `0x${sha256Hex(canonicalJson(body))}`;

// ---------------------------------------------------------------------------
// Safe Transaction Builder

export type BuilderInput = {
  name: string;
  type: string;
  internalType?: string;
};

/** A Safe Transaction Builder call the pool manager makes. */
export type ManagerCall = {
  to: string;
  method: string;
  inputs: BuilderInput[];
  values: Record<string, string>;
};

export type BatchFile = {
  version: "1.0";
  chainId: string;
  createdAt: number;
  meta: {
    name: string;
    description: string;
    txBuilderVersion: string;
    createdFromSafeAddress: string;
    createdFromOwnerAddress: string;
    checksum?: string;
  };
  transactions: {
    to: string;
    value: string;
    data: null;
    contractMethod: { inputs: BuilderInput[]; name: string; payable: false };
    contractInputsValues: Record<string, string>;
  }[];
};

// The Transaction Builder's own serialization (safe-react-apps, tx-builder
// `lib/checksum.ts`): sorted keys, the key list first, every value followed by
// a comma; the name is excluded so a renamed batch keeps its checksum.
const replacer = (_: string, value: unknown) =>
  value === undefined ? null : value;
function serializeForChecksum(json: any): string {
  if (Array.isArray(json))
    return `[${json.map((item) => serializeForChecksum(item)).join(",")}]`;
  if (typeof json === "object" && json !== null) {
    const keys = Object.keys(json).sort();
    let serialized = `{${JSON.stringify(keys, replacer)}`;
    for (const key of keys) serialized += `${serializeForChecksum(json[key])},`;
    return `${serialized}}`;
  }
  return `${JSON.stringify(json, replacer)}`;
}

export function transactionBuilderChecksum(batch: BatchFile) {
  const { checksum: _omitted, ...meta } = batch.meta;
  return keccak256(
    toUtf8Bytes(
      serializeForChecksum({ ...batch, meta: { ...meta, name: null } }),
    ),
  );
}

/**
 * A batch the Safe{Wallet} Transaction Builder imports. Each call is listed with
 * its decoded method and arguments, so owners review every call separately in
 * the Safe interface before the batch executes as one MultiSend transaction.
 * `createdAt` is fixed so two people preparing the same plan get identical files.
 */
export function transactionBuilderBatch({
  chainId,
  safe,
  name,
  description,
  calls,
}: {
  chainId: number;
  safe: string;
  name: string;
  description: string;
  calls: ManagerCall[];
}): BatchFile {
  assert.ok(calls.length > 0, "Empty Safe batch");
  const batch: BatchFile = {
    version: "1.0",
    chainId: String(chainId),
    createdAt: 0,
    meta: {
      name,
      description,
      txBuilderVersion: "1.18.0",
      createdFromSafeAddress: getAddress(safe),
      createdFromOwnerAddress: "",
    },
    transactions: calls.map((call) => ({
      to: getAddress(call.to),
      value: "0",
      data: null,
      contractMethod: {
        inputs: call.inputs,
        name: call.method,
        payable: false,
      },
      contractInputsValues: call.values,
    })),
  };
  batch.meta.checksum = transactionBuilderChecksum(batch);
  return batch;
}

/** Splits items, in order, into consecutive groups of at most `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  assert.ok(Number.isSafeInteger(size) && size > 0, "Invalid batch size");
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    groups.push(items.slice(i, i + size));
  return groups;
}
