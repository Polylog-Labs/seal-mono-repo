import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import {
  canonicalJson,
  chunk,
  digestOf,
  linkBytecode,
  linkedLibraries,
  predictCreateAddress,
  sizeProblems,
  transactionBuilderBatch,
  transactionBuilderChecksum,
} from "../../lib/deploy-plan.ts";

const deployer = "0x1234567890123456789012345678901234567890";
const pool = "0xF831de50F3884Cf0f8550Bb129032a80CB5a26B7";

test("CREATE predictions agree with cast at nonce encoding boundaries", () => {
  // cast compute-address 0x1234567890123456789012345678901234567890 --nonce N
  for (const [nonce, address] of [
    [0, pool],
    [1, "0x55424E77A7E34815C8AC3008e96cFbC3C98bb746"],
    [127, "0x47d9b57912b94f10cA74bc2f63123Fb62EA94DeA"],
    [128, "0xDbD1F1ef8295bCb7f23a8CeC8E853F8c4e45C571"],
    [255, "0xbCa782Ce1FdaA7792aA376Bacb06d0629c92B29C"],
    [256, "0x6415E4A3b0E30fc7CB6fd0d5254155eDddceBd0e"],
  ] as const) {
    assert.equal(predictCreateAddress(deployer, nonce), address);
    assert.equal(predictCreateAddress(deployer, BigInt(nonce)), address);
  }
});

test("linking fills every referenced byte range and leaves the opcodes intact", () => {
  const placeholder = "__$" + "a".repeat(34) + "$__";
  const where = (start: number) => ({ start, length: 20 });
  const links = {
    "A.sol": { Wrap: [where(1), where(43)] },
    "B.sol": { Add: [where(22)] },
  };
  assert.deepEqual(linkedLibraries(links), ["Add", "Wrap"]);
  const code =
    "0x73" + placeholder + "73" + placeholder + "73" + placeholder + "00";
  const wrap = pool.slice(2).toLowerCase();
  assert.equal(
    linkBytecode(code, links, { Wrap: pool, Add: deployer }),
    `0x73${wrap}73${deployer.slice(2)}73${wrap}00`,
  );
});

test("runtime and initcode each fit at the exact byte limit", () => {
  const initcode = "0x" + "ab".repeat(49_152);
  const runtime = "0x" + "cd".repeat(24_576);
  assert.deepEqual(sizeProblems("Pool", { initcode, runtime }), []);
  const problems = sizeProblems("Pool", {
    initcode: initcode + "00",
    runtime: runtime + "00",
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /initcode is 49153 bytes/);
  assert.match(problems[1], /runtime is 24577 bytes/);
});

test("the plan digest preserves step order and full-width quantities across JSON round trips", () => {
  const body = {
    steps: [{ to: pool, gas: 9007199254740993n }, { to: deployer }],
    chainId: 1,
  };
  const expected = `{"chainId":1,"steps":[{"gas":"9007199254740993","to":"${pool}"},{"to":"${deployer}"}]}`;
  assert.equal(canonicalJson(body), expected);
  assert.equal(digestOf(body), "0x" + hash("sha256", expected));
  assert.equal(digestOf(JSON.parse(expected)), digestOf(body));
  assert.notEqual(
    digestOf({ ...body, steps: body.steps.toReversed() }),
    digestOf(body),
  );
});

test("a Safe batch keeps its checksum on rename and binds the ordered calls", () => {
  const batch = transactionBuilderBatch({
    chainId: 1,
    safe: deployer,
    name: "Launch",
    description: "Register two positions",
    calls: ["0", "1"].map((mode) => ({
      to: pool,
      method: "registerPosition",
      inputs: [
        { name: "token", type: "address" },
        { name: "mode", type: "uint256" },
      ],
      values: { token: deployer, mode },
    })),
  });
  assert.equal(batch.chainId, "1");
  assert.equal(batch.meta.createdFromSafeAddress, deployer);
  assert.deepEqual(
    batch.transactions.map((tx) => tx.contractInputsValues.mode),
    ["0", "1"],
  );
  batch.meta.name = "Reviewed launch";
  assert.equal(transactionBuilderChecksum(batch), batch.meta.checksum);
  batch.transactions.reverse();
  assert.notEqual(transactionBuilderChecksum(batch), batch.meta.checksum);
});

test("batching preserves plan order and fills every group except possibly the last", () => {
  for (const length of [0, 1, 7, 8, 16, 18, 37]) {
    const steps = Array.from({ length }, (_, i) => i);
    for (const size of [1, 4, 8, 16]) {
      const groups = chunk(steps, size);
      assert.deepEqual(groups.flat(), steps);
      assert.equal(groups.length, Math.ceil(length / size));
      groups.forEach((group, i) =>
        assert.equal(group.length, Math.min(size, length - i * size)),
      );
    }
  }
});
