import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  Interface,
  ZeroAddress,
  ZeroHash,
  getBytes,
  hexlify,
  keccak256,
  toBeHex,
} from "ethers";
import config from "../../../config/sepolia/testnet-config.json" with { type: "json" };
import { calls } from "../../release/sepolia-batches.ts";
import {
  checkSequence,
  compareRoute,
  opening,
  stepCost,
  verifyClaims,
} from "../../release/sepolia-route.ts";

const abi = new Interface([
  "function evaluate(uint256 stage, bytes proof, uint256[16] statement) view returns (bytes32, bytes32)",
]);
const block = 12332123;
const certProof = Buffer.alloc(80_652, 0xaa);
const rows = Buffer.alloc(608);
const digest = keccak256(Buffer.alloc(16 * 304));
const slot = [ZeroAddress, ZeroAddress, 0n, ZeroHash, ZeroHash, 123n];
function certify(hash = digest, proof = certProof) {
  return calls.encodeFunctionData("certify", [proof, hash]);
}
function settle(proof = "0x") {
  return calls.encodeFunctionData("settle", [
    config.sealPool.pool,
    proof,
    rows,
    [slot],
  ]);
}
function compact(fri: boolean, packet: Buffer) {
  return calls.encodeFunctionData("authenticateCompact", [fri, packet]);
}

// Build the expanded column matrix first. Compress alternating columns
// and include one sibling to distinguish the verified bytes from the claim.
function fixture(fri: boolean) {
  const roots = Buffer.alloc(fri ? 256 : 96, 42);
  const indices = Array.from({ length: 20 }, (_, i) =>
    Buffer.from(getBytes(toBeHex(0x112233 + i, 32))),
  );
  const columns = Array.from({ length: fri ? 8 : 24 }, (_, i) =>
    Array.from({ length: 20 }, (_, j) =>
      Buffer.alloc(32, i + (i % 2 === 0 ? 0 : j)),
    ),
  );
  const head = Buffer.concat([roots, ...indices, ...columns.flat()]);
  const siblings = Buffer.alloc(32, 0xaf);
  const mask = Buffer.from(fri ? "000055" : "555555", "hex");
  const packet = Buffer.concat([
    mask,
    roots,
    ...indices.map((x) => x.subarray(29)),
    ...columns.flatMap((c, i) => (i % 2 === 0 ? [c[0]] : c)),
    siblings,
  ]);
  return {
    data: compact(fri, packet),
    packet,
    proof: Buffer.concat([head, siblings]),
    claim: keccak256(head),
  };
}
const input = fixture(false),
  fri = fixture(true);
const route = [input.data, fri.data, certify(), settle()];

test("reconstruct both verifier openings, including high index bytes and repeated columns", () => {
  for (const [mode, f] of [
    [false, input],
    [true, fri],
  ] as const) {
    assert.deepEqual(opening(f.data, mode, 20), {
      proof: f.proof,
      claim: f.claim,
    });
    assert.throws(() => opening(f.data, !mode, 20), /kind/);
    for (const bad of [
      Buffer.alloc(2),
      Buffer.alloc(131073),
      f.packet.subarray(0, -33),
      f.packet.subarray(0, -1),
    ])
      assert.throws(() => opening(compact(mode, bad), mode, 20));
  }
  const wrongMask = Buffer.from(fri.packet);
  wrongMask[1] = 1;
  assert.throws(() => opening(compact(true, wrongMask), true, 20), /mask/);
});

test("replay both paths and the same certified padded statement at one anchor", async () => {
  const stages: bigint[] = [];
  await verifyClaims(
    {
      call: async ({ to, blockTag, data }) => {
        assert.equal(to, config.sealPool.aggregateVerifier);
        assert.equal(blockTag, block);
        const [stage, proof, limbs] = abi.decodeFunctionData("evaluate", data!);
        stages.push(stage);
        if (stage === 6n) {
          assert.equal(proof, hexlify(certProof));
          const bytes = Buffer.from(getBytes(digest));
          assert.deepEqual(
            [...limbs],
            Array.from({ length: 16 }, (_, i) =>
              BigInt(bytes[2 * i] + bytes[2 * i + 1] * 256),
            ),
          );
          return abi.encodeFunctionResult("evaluate", [input.claim, fri.claim]);
        }
        const f = stage === 7n ? input : fri;
        assert.equal(proof, hexlify(f.proof));
        assert.deepEqual([...limbs], Array(16).fill(0n));
        return abi.encodeFunctionResult("evaluate", [f.claim, ZeroHash]);
      },
    },
    block,
    route,
  );
  assert.deepEqual(stages, [7n, 8n, 6n]);
});

test("replay the 22-query release paths and certified statement", async () => {
  const dir = new URL(
    "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/",
    import.meta.url,
  );
  const batch = JSON.parse(readFileSync(new URL("batch.json", dir), "utf8"));
  const prefix = readFileSync(new URL("paths/root.prefix", dir));
  assert.equal(batch.indices.length, 22);
  assert.equal(prefix.length, 86_180);

  // Send every leaf explicitly. The synthetic test covers repeated columns.
  const paths = [false, true].map((isFri) => {
    const proof = readFileSync(
      new URL(isFri ? "paths/root.fri" : "paths/root.inputs", dir),
    );
    const roots = isFri ? 256 : 96;
    const end = roots + (1 + (isFri ? 8 : 24)) * 22 * 32;
    const indices = Array.from({ length: 22 }, (_, i) => {
      const at = roots + 32 * i;
      return proof.subarray(at + 29, at + 32);
    });
    const packet = Buffer.concat([
      Buffer.alloc(3),
      proof.subarray(0, roots),
      ...indices,
      proof.subarray(roots + 22 * 32),
    ]);
    return {
      data: compact(isFri, packet),
      proof,
      claim: keccak256(proof.subarray(0, end)),
    };
  });
  const packed = Buffer.alloc((batch.real + 1) * 304);
  for (let i = 0; i <= batch.real; ++i) {
    for (const [j, x] of batch.slotValues[i].entries()) {
      const monty = (BigInt(x) * 33_554_430n) % 2_130_706_433n;
      packed.writeUInt32LE(Number(monty), i * 304 + j * 4);
    }
  }
  const data = [
    ...paths.map((p) => p.data),
    certify(batch.digest, prefix),
    calls.encodeFunctionData("settle", [
      config.sealPool.pool,
      "0x",
      packed,
      Array(batch.real).fill(slot),
    ]),
  ];
  const stages: bigint[] = [];
  await verifyClaims(
    {
      call: async ({ data: payload }) => {
        const [stage, proof, limbs] = abi.decodeFunctionData(
          "evaluate",
          payload!,
        );
        stages.push(stage);
        if (stage === 6n) {
          assert.equal(proof, hexlify(prefix));
          assert.deepEqual([...limbs], batch.digestLimbs.map(BigInt));
          return abi.encodeFunctionResult(
            "evaluate",
            paths.map((p) => p.claim),
          );
        }
        const path = paths[Number(stage) - 7];
        assert.equal(proof, hexlify(path.proof));
        return abi.encodeFunctionResult("evaluate", [path.claim, ZeroHash]);
      },
    },
    block,
    data,
  );
  assert.deepEqual(stages, [7n, 8n, 6n]);
  for (const bad of [
    data.with(0, input.data),
    data.with(1, fri.data),
    data.with(2, certify(batch.digest, certProof)),
  ]) {
    await assert.rejects(
      verifyClaims(
        {
          call: async () => {
            throw new Error("unexpected replay");
          },
        },
        block,
        bad,
      ),
      /Unaligned|Truncated/,
    );
  }
});

test("reject a different digest, short prefix, embedded proof or swapped path before replay", async () => {
  let count = 0;
  const rpc = {
    call: async () => {
      count++;
      return "0x";
    },
  };
  for (const bad of [
    route.with(2, certify(ZeroHash)),
    route.with(2, certify(digest, certProof.subarray(1))),
    route.with(3, settle("0x12")),
    route.with(1, input.data),
  ])
    await assert.rejects(verifyClaims(rpc, block, bad));
  assert.equal(count, 0);
});

test("an unrelated prefix, a different opening or a verifier failure cannot count as evidence", async () => {
  const responses = [
    [input.claim, ZeroHash],
    [fri.claim, ZeroHash],
    [input.claim, fri.claim],
  ];
  for (const stage of [0, 1, 2]) {
    let i = 0;
    await assert.rejects(
      verifyClaims(
        {
          call: async () => {
            const pair = responses[i++];
            return abi.encodeFunctionResult(
              "evaluate",
              i - 1 === stage ? pair.with(0, ZeroHash) : pair,
            );
          },
        },
        block,
        route,
      ),
      /disagree/,
    );
  }
  let count = 0;
  await assert.rejects(
    verifyClaims(
      {
        call: async () => {
          count++;
          throw new Error("reverted");
        },
      },
      block,
      route,
    ),
    /reverted/,
  );
  assert.equal(count, 1);
  await assert.rejects(
    verifyClaims({ call: async () => "0x" }, block, route),
    /Malformed/,
  );
});

test("charge the effective EIP-1559 price from the signed caps and receipt gas", () => {
  const entry = (cap: bigint, price: bigint) =>
    ({
      tx: { type: 2, value: 0n, maxFeePerGas: cap, maxPriorityFeePerGas: 3n },
      baseFee: 8n,
      receipt: { gasUsed: 21_000n, gasPrice: price },
    }) as Parameters<typeof stepCost>[0];
  assert.deepEqual(stepCost(entry(10n, 10n)), {
    gasPriceWei: "10",
    feeWei: "210000",
  });
  assert.deepEqual(stepCost(entry(20n, 11n)), {
    gasPriceWei: "11",
    feeWei: "231000",
  });
  assert.throws(() => stepCost(entry(7n, 7n)), /EIP-1559/);
  assert.throws(() => stepCost(entry(10n, 11n)), /price/);
});

test("require four distinct transaction hashes before using a provider", async () => {
  const hashes = Array.from({ length: 4 }, (_, i) => toBeHex(i, 32));
  const rpc = {} as Parameters<typeof compareRoute>[0];
  for (const bad of [
    hashes.slice(1),
    hashes.with(2, hashes[1]),
    hashes.with(0, "0x"),
  ])
    await assert.rejects(compareRoute(rpc, rpc, bad), /distinct/);
});

test("require canonical order and consecutive nonces from a single signer", () => {
  const entry = (
    blockNumber: number,
    index: number,
    nonce: number,
    from = ZeroAddress,
    blockHash = ZeroHash,
  ) =>
    ({
      blockNumber,
      blockHash,
      tx: { index, from, nonce },
    }) as Parameters<typeof checkSequence>[1];
  const first = entry(10, 2, 3);
  checkSequence(undefined, first);
  checkSequence(first, entry(10, 3, 4));
  checkSequence(first, entry(11, 0, 4));
  for (const next of [
    entry(11, 1, 6),
    entry(10, 2, 4),
    entry(10, 1, 4),
    entry(9, 3, 4),
    entry(10, 3, 4, ZeroAddress, toBeHex(1, 32)),
    entry(10, 3, 4, toBeHex(1, 20)),
  ])
    assert.throws(() => checkSequence(first, next));
});
