import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dataLength, getBytes, Interface, keccak256 } from "ethers";
import { readVerifierData } from "../../lib/ethereum-creations.ts";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const spec = read("docs/hash-based/SPEC.md");

test("source paths and just commands in the protocol specification resolve", () => {
  // Paths in inline code start at the repository root. Ignore build outputs,
  // package names and bare file names used in the surrounding discussion.
  const paths = spec.matchAll(/`([a-z][\w-]*\/[\w./-]+)`/g);
  const missing = new Set<string>();
  for (const [, path] of paths)
    if (!existsSync(new URL(path, root))) missing.add(path);
  assert.deepEqual([...missing], []);

  const recipes = execFileSync("just", ["--summary"], {
    cwd: root,
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  for (const [, name] of spec.matchAll(/`just ([\w-]+)\b/g))
    assert.ok(recipes.includes(name), `Unknown recipe in SPEC.md: ${name}`);
});

test("the specification uses the release root key and split path settings", () => {
  const generate = read("scripts/just/operations.just").match(
    /-- (gen-sol-root --key (\S+) --name \w+ --paths \d+)$/m,
  );
  assert.ok(generate, "expected the root generator in just generate-verifiers");
  const [, command, key] = generate;
  assert.ok(spec.includes(`seal-stark ${command}`), command);
  const path = new URL(key, new URL("crates/", root));
  assert.ok(existsSync(path), key);
  const relative = path.pathname.slice(root.pathname.length);
  assert.ok(spec.includes("`" + relative + "`"), relative);
});

function section(id: string) {
  const body = spec.split(/^### /m).find((s) => s.startsWith(id + " "));
  assert.ok(body, `Missing §${id}`);
  return body;
}

function row(id: string, label: string) {
  const rows = section(id)
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    )
    .filter(([key]) => key === label);
  assert.equal(rows.length, 1, `Expected one row for ${label} in §${id}`);
  return rows[0].slice(1);
}

test("the ABI calldata sizes in §§5.3 and 6.9 match the four release fixtures", () => {
  for (const [id, verifier, fixtures] of [
    ["5.3", "Transact", ["transact-transfer", "transact-withdraw"]],
    ["6.9", "Consolidate", ["consolidate-eight", "consolidate-three"]],
  ] as const) {
    const abi = new Interface(
      read(`seal-pool/packages/sdk/src/abi/${verifier}VerifierP100T.json`),
    );
    const calls = fixtures.map((name) => {
      const { calldata, pv } = JSON.parse(
        read(
          `seal-pool/packages/contracts/test/fixtures/seal/${name}-p100t.json`,
        ),
      );
      return getBytes(abi.encodeFunctionData("verify", [calldata, pv]));
    });
    const sizes = calls.map((call) => call.length);
    const zeros = calls.map((call) => call.filter((b) => b === 0).length);
    const floor = sizes.map(
      (size, i) => 21000 + 10 * (4 * size - 3 * zeros[i]),
    );
    const format = (n: number) => n.toLocaleString("en-US");
    assert.deepEqual(row(id, "ABI calldata, bytes"), sizes.map(format));
    assert.deepEqual(row(id, "Zero bytes"), zeros.map(format));
    assert.deepEqual(
      row(id, "EIP-7623 floor, 21,000 + 10·tokens"),
      floor.map(format),
    );
  }
});

const batch = JSON.parse(
  read("seal-pool/packages/contracts/test/fixtures/seal/batch/batch.json"),
) as {
  real: number;
  slots: number;
  slotValues: number[][];
  digest: string;
  digestLimbs: number[];
  indices: number[];
  rootCalldataBytes: number;
};

function verifierConstants(verifier: string) {
  const constants = read(
    `seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/${verifier}Constants.sol`,
  );
  return (name: string) => {
    const match = constants.match(new RegExp(`constant ${name} = (\\d+);`));
    assert.ok(match, `${verifier}.${name}`);
    return Number(match[1]);
  };
}

test("the direct profiles and trace dimensions match both generated verifiers", () => {
  for (const [verifier, profile, id] of [
    ["TransactP100T", "Transact P100T", "2.8"],
    ["ConsolidateP100T", "Consolidation P100T", "6.8"],
  ]) {
    const constant = verifierConstants(verifier);
    // The hiding prover doubles the trace degree before the LDE (evm/shape.rs).
    const logBlowup = constant("LOG_LDE") - constant("LOG_TRACE") - 1;
    assert.deepEqual(row("0.6", profile).slice(0, 3), [
      String(logBlowup),
      String(constant("NUM_QUERIES")),
      String(constant("POW_BITS")),
    ]);
    const shape = `${constant("TRACE_N")} × ${constant("TRACE_WIDTH")}`;
    assert.equal(row(id, "Trace")[0].split(" (")[0], shape);
    assert.deepEqual(row(id, "Public values"), [
      String(constant("NUM_PUBLIC")),
    ]);
  }
});

test("the root parameters in §A.6 match the generated verifier and fixture", () => {
  const constant = verifierConstants("RootTransact16P100");
  const queries = constant("NUM_QUERIES");
  assert.equal(batch.indices.length, queries);
  const fixture = new URL(
    "seal-pool/packages/contracts/test/fixtures/seal/batch/",
    root,
  );
  const proof = readFileSync(new URL("root.calldata", fixture));
  const prefix = readFileSync(new URL("paths/root.prefix", fixture));
  assert.equal(proof.length, batch.rootCalldataBytes);
  assert.equal(prefix.length, constant("CD_SIBLINGS"));
  assert.equal(
    prefix.length,
    constant("CD_QUERIES") + queries * constant("PER_QUERY"),
  );
  assert.deepEqual(proof.subarray(0, prefix.length), prefix);
  assert.deepEqual(row("A.6", "Queries"), [String(queries)]);
  assert.deepEqual(row("A.6", "Query PoW"), [`${constant("POW_BITS")} bits`]);
});

test("§A.5 reproduces the release digest from the real rows and one padding row", () => {
  const p = 0x7f000001n;
  const { slots, real, slotValues } = batch;
  assert.equal(slots, 16);
  assert.equal(slotValues.length, slots);
  assert.ok(0 < real && real < slots);
  const padding = slotValues[real];
  assert.ok(padding.slice(48).every((v) => v === 0));
  const rows = slotValues.slice(0, real);
  while (rows.length < slots) rows.push(padding);
  assert.deepEqual(rows, slotValues);

  const encoded = Buffer.alloc(4864);
  let offset = 0;
  for (const row of rows) {
    assert.equal(row.length, 76);
    for (const v of row) {
      assert.ok(Number.isInteger(v) && 0 <= v && v < p);
      offset = encoded.writeUInt32LE(Number((BigInt(v) << 32n) % p), offset);
    }
  }
  assert.equal(offset, encoded.length);
  const digest = keccak256(encoded);
  assert.equal(digest, batch.digest);
  const bytes = Buffer.from(digest.slice(2), "hex");
  const limbs = Array.from({ length: 16 }, (_, i) => bytes.readUInt16LE(2 * i));
  assert.deepEqual(limbs, batch.digestLimbs);
  assert.ok(section("A.5").includes(digest), "missing §A.5 digest example");
});

test("verifier data sizes include the leading STOP byte returned by each constructor", async () => {
  const tables = await readVerifierData(fileURLToPath(root));
  assert.equal(tables.size, 5);
  for (const name of ["TransactP100T", "ConsolidateP100T"]) {
    const data = tables.get(name + "Data")!;
    assert.equal(dataLength(data), verifierConstants(name)("DATA_LEN") + 1);
  }
  const total = [0, 1, 2].reduce(
    (n, part) =>
      n + dataLength(tables.get("RootTransact16P100Data" + part)!) - 1,
    0,
  );
  assert.equal(total, verifierConstants("RootTransact16P100")("DATA_LEN"));
});
