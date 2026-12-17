/** Read-only evidence for one direct, consecutive four-call batch from a single signer. */
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  Interface,
  dataLength,
  getBytes,
  isHexString,
  keccak256,
  type JsonRpcProvider,
} from "ethers";
import { settlementPrice } from "../lib/settlement-cost.ts";
import config from "../../config/sepolia/testnet-config.json" with { type: "json" };
import {
  calls,
  chainId,
  check,
  checkSettlement,
  decodeSettlement,
  EvidenceError,
  provider,
  read,
  readDirect,
} from "./sepolia-batches.ts";

const verifier = new Interface([
  "function evaluate(uint256 stage, bytes proof, uint256[16] statement) view returns (bytes32, bytes32)",
]);
const { pool, aggregateVerifier, batchSettlement } = config.sealPool;
const pins: Record<string, string> = config.sealPool.codeHashes;
const names = ["inputs", "fri", "certify", "settle"];
// The certified prefix ends at CD_SIBLINGS. Both openings use the same
// layout. This only selects a decoder. Stage 6 of the pinned verifier
// authenticates the prefix and must return the two reconstructed claims.
function queryCount(prefix: string) {
  switch (dataLength(prefix)) {
    case 80_652:
      return 20;
    case 86_180:
      return 22;
    default:
      throw new EvidenceError("Expected a supported 16-slot prefix");
  }
}

// Reproduce BatchSettlement.authenticateCompact. The verifier hashes roots,
// expanded indices and column-major leaves, excluding the sibling paths.
export function opening(data: string, fri: boolean, queries: 20 | 22) {
  const args = calls.decodeFunctionData("authenticateCompact", data);
  check(args.fri === fri, "Wrong opening kind");
  const packet = Buffer.from(getBytes(args.packet));
  const roots = fri ? 256 : 96;
  const columns = fri ? 8 : 24;
  check(
    packet.length >= 3 + roots + 3 * queries && packet.length <= 128 * 1024,
    "Invalid packet length",
  );
  const mask = packet.readUIntBE(0, 3);
  check(mask >>> columns === 0, "Invalid column mask");
  const head = Buffer.alloc(roots + (1 + columns) * queries * 32);
  packet.copy(head, 0, 3, 3 + roots);
  let source = 3 + roots,
    target = roots;
  for (let i = 0; i < queries; i++) {
    packet.copy(head, target + 29, source, source + 3);
    source += 3;
    target += 32;
  }
  for (let i = 0; i < columns; i++) {
    const repeated = (mask & (1 << i)) !== 0;
    const length = repeated ? 32 : 32 * queries;
    check(source + length <= packet.length, "Truncated opening");
    const column = packet.subarray(source, source + length);
    head.fill(column, target, target + 32 * queries);
    source += length;
    target += 32 * queries;
  }
  const siblings = packet.subarray(source);
  check(siblings.length % 32 === 0, "Unaligned sibling list");
  return { proof: Buffer.concat([head, siblings]), claim: keccak256(head) };
}

type Step = Awaited<ReturnType<typeof readDirect>>;
type Reader = Pick<
  JsonRpcProvider,
  | "getNetwork"
  | "getCode"
  | "getBlock"
  | "getTransaction"
  | "getTransactionReceipt"
  | "getLogs"
  | "call"
>;

export async function verifyClaims(
  rpc: Pick<Reader, "call">,
  blockTag: number,
  data: string[],
) {
  const { proof, digest } = calls.decodeFunctionData("certify", data[2]);
  const last = decodeSettlement(data[3]);
  check(
    last.proof === "0x" && last.digest === digest,
    "Certification does not match settlement",
  );
  const queries = queryCount(proof);
  const inputs = opening(data[0], false, queries);
  const fri = opening(data[1], true, queries);
  const bytes = Buffer.from(getBytes(digest));
  const statement = Array.from({ length: 16 }, (_, i) =>
    bytes.readUInt16LE(2 * i),
  );
  async function evaluate(
    stage: number,
    body: string | Buffer,
    limbs: number[],
  ) {
    const payload = verifier.encodeFunctionData("evaluate", [
      stage,
      body,
      limbs,
    ]);
    // A reverted evaluation is a failed proof check. Never retry it.
    const result = await rpc.call({
      to: aggregateVerifier,
      blockTag,
      data: payload,
    });
    check(isHexString(result, 64), "Malformed verifier response");
    return verifier.decodeFunctionResult("evaluate", result);
  }
  const unused = Array(16).fill(0);
  for (const [stage, path] of [
    [7, inputs],
    [8, fri],
  ] as const) {
    const [claim, empty] = await evaluate(stage, path.proof, unused);
    check(
      claim === path.claim && BigInt(empty) === 0n,
      "Opening replay disagrees with local claim",
    );
  }
  const [first, second] = await evaluate(6, proof, statement);
  check(
    first === inputs.claim && second === fri.claim,
    "Proof prefix and paths disagree",
  );
}

async function finalized(rpc: Reader) {
  check(
    (await rpc.getNetwork()).chainId === BigInt(chainId),
    "Expected Sepolia",
  );
  const block = await read("finalized block", () => rpc.getBlock("finalized"));
  check(
    block.number >= config.sealPool.deploymentBlock &&
      isHexString(block.hash, 32),
    "Missing finalized head",
  );
  return block;
}

// This direct route uses EIP-1559 transactions. Recover the price from
// the signed caps and the inclusion block rather than trusting an RPC fee.
export function stepCost(step: Step) {
  const { tx, receipt, baseFee } = step;
  const price = settlementPrice(tx, baseFee);
  check(price !== undefined, "Expected an EIP-1559 batch transaction");
  check(receipt.gasPrice === price, "Inconsistent gas price");
  return {
    gasPriceWei: price.toString(),
    feeWei: (receipt.gasUsed * price).toString(),
  };
}

export function checkSequence(previous: Step | undefined, step: Step) {
  if (previous) {
    check(
      step.tx.from === previous.tx.from &&
        step.tx.nonce === previous.tx.nonce + 1,
      "Expected consecutive transactions from one signer",
    );
    check(
      step.blockNumber > previous.blockNumber ||
        (step.blockNumber === previous.blockNumber &&
          step.blockHash === previous.blockHash &&
          step.tx.index > previous.tx.index),
      "Steps out of order",
    );
  }
}

async function scan(rpc: Reader, hashes: string[], anchor: number) {
  const at = await read("anchor", () => rpc.getBlock(anchor));
  check(at.number === anchor && isHexString(at.hash, 32), "Missing anchor");
  for (const address of [batchSettlement, aggregateVerifier, pool]) {
    const code = await read("runtime", () => rpc.getCode(address, anchor));
    check(
      code !== "0x" && keccak256(code) === pins[address],
      "Sepolia runtime mismatch",
    );
  }
  const steps: Step[] = [];
  for (const hash of hashes) {
    const step = await readDirect(rpc, hash);
    check(step.blockNumber <= anchor, "Unfinalized route");
    check(
      step.blockNumber !== anchor || step.blockHash === at.hash,
      "Settlement differs from anchor",
    );
    checkSequence(steps.at(-1), step);
    steps.push(step);
  }
  const last = steps[3];
  const totals = checkSettlement(last.tx.data, last.receipt.logs);
  await verifyClaims(
    rpc,
    anchor,
    steps.map((s) => s.tx.data),
  );
  check(
    (await read("anchor", () => rpc.getBlock(anchor))).hash === at.hash,
    "Finalized anchor changed",
  );
  return {
    blockHash: at.hash,
    events: steps.map(({ receipt }) =>
      receipt.logs.map((l) => [l.index, l.address, l.topics, l.data]),
    ),
    calls: steps.map((step, i) => ({
      step: names[i],
      blockNumber: step.blockNumber,
      blockHash: step.blockHash,
      index: step.tx.index,
      signedBytes: step.signedBytes,
      gasLimit: step.tx.gasLimit.toString(),
      gasUsed: step.receipt.gasUsed.toString(),
      ...stepCost(step),
    })),
    totals,
  };
}

export async function compareRoute(
  first: Reader,
  second: Reader,
  hashes: string[],
) {
  check(
    hashes.length === 4 &&
      hashes.every((h) => isHexString(h, 32)) &&
      new Set(hashes).size === 4,
    "Expected four distinct transaction hashes",
  );
  check(
    config.chainId === chainId &&
      config.sealPool.chainId === chainId &&
      new URL(config.rpcUrl).origin !== new URL(config.rpcFallbacks[0]).origin,
    "Expected two distinct Sepolia providers",
  );
  const a = await finalized(first),
    b = await finalized(second);
  const anchor = Math.min(a.number, b.number);
  const left = await scan(first, hashes, anchor);
  const right = await scan(second, hashes, anchor);
  check(
    isDeepStrictEqual(left, right) &&
      [a, b].every((h) => h.number > anchor || h.hash === left.blockHash),
    "RPC providers disagree on finalized route",
  );
  return {
    chainId,
    anchor,
    blockHash: left.blockHash,
    calls: left.calls,
    ...left.totals,
    signedBytes: left.calls.reduce((sum, s) => sum + s.signedBytes, 0),
    feeWei: left.calls
      .reduce((sum, s) => sum + BigInt(s.feeWei), 0n)
      .toString(),
    gasUsed: left.calls
      .reduce((sum, s) => sum + BigInt(s.gasUsed), 0n)
      .toString(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const first = provider(config.rpcUrl),
    second = provider(config.rpcFallbacks[0]);
  try {
    console.log(
      JSON.stringify(
        await compareRoute(
          first,
          second,
          process.argv.slice(2).map((s) => s.toLowerCase()),
        ),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      error instanceof EvidenceError
        ? error.message
        : "Could not verify Sepolia route",
    );
    process.exitCode = 1;
  } finally {
    first.destroy();
    second.destroy();
  }
}
