// Proves with the WASM build under Node (docs/SPEC.md §7): a transfer and a consolidation from
// JSON witnesses (OS randomness: crypto.getRandomValues), checks the results, and writes them
// for the forge test (contracts/test/WasmProof.t.sol). The witnesses name the pool as the SDK
// does, by the root and each input's path from a PoolTree; the transfer is also proved from the
// witness of every leaf. Run by scripts/test-wasm.sh:
//   node node-test.ts PKG_DIR TRANSACT_WITNESS CONSOLIDATE_WITNESS OUT_DIR
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [pkg, transactWitness, consolidateWitness, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: node node-test.ts PKG_DIR TRANSACT_WITNESS CONSOLIDATE_WITNESS OUT_DIR");
  process.exit(2);
}
const seal = await import(pathToFileURL(join(pkg, "seal_wasm.js")).href);
const exports = seal.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });

function check(cond, what) {
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
}

function prove(name, fn, witnessPath) {
  const witness = readFileSync(witnessPath, "utf8");
  const t = performance.now();
  const r = fn(witness);
  const ms = performance.now() - t;
  const mib = exports.memory.buffer.byteLength / 2 ** 20;
  console.log(`${name}: ${(ms / 1000).toFixed(2)} s, wasm memory ${mib.toFixed(0)} MiB, proof ${(r.proof.length - 2) / 2} bytes`);
  writeFileSync(join(out, `${name}.json`), JSON.stringify(r, null, 2));
  return [JSON.parse(witness), r];
}

// The synchronous helpers reproduce the cross-implementation vectors of seal-core
// (seal/crates/core/testdata/sdk-vectors.json, written by `seal-stark gen-sdk-vectors`).
const V = JSON.parse(readFileSync(new URL("../../seal-core/testdata/sdk-vectors.json", import.meta.url), "utf8"));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const each = (key, fn) => {
  check(V[key].length > 0, `${key}: vectors`);
  V[key].forEach((c, i) => check(fn(c), `${key} vector ${i}`));
};
each("accounts", (c) => seal.accountPk(c.words) === c.pk);
each("noteSecret", (c) =>
  same(seal.noteSecret(c.words, BigInt(c.chainId), c.pool, c.kind, c.nonce, c.index), c.secret),
);
each("precommitment", (c) => seal.precommitment(c.pk, c.blind) === c.pre);
each("requestPre", (c) => seal.requestPre(c.words, BigInt(c.chainId), c.pool, c.nonce) === c.pre);
each("pendPre", (c) => seal.pendPre(c.recipientPk, c.refundPk, c.rho) === c.pendPre);
each("noteCommitment", (c) => seal.noteCommitment(c.position, c.shares, c.pre) === c.cm);
each("scope", (c) => same(seal.scope(BigInt(c.chainId), c.pool), c.scope));
each("nullifier", (c) => seal.nullifier(c.sk, c.cm, c.index, c.scope) === c.nf);
each("pendingNullifier", (c) => seal.pendingNullifier(c.pendPre, c.cm, c.index, c.scope) === c.nf);
const refused = (fn) => {
  try {
    fn();
  } catch (e) {
    return e instanceof Error;
  }
  return false;
};
const s0 = V.nullifier[0];
check(refused(() => seal.nullifier(s0.sk.slice(1), s0.cm, 0, s0.scope)), "a short sk is refused");
check(refused(() => seal.nullifier(s0.sk, s0.cm, 0, [2130706433, 0, 0, 0, 0])), "a non-canonical scope is refused");
check(refused(() => seal.noteSecret(V.accounts[0].words, 1n, V.scope[0].pool, "output.rho", V.noteSecret[1].nonce, 3)), "output slot 3 is refused");
console.log(`sdk vectors: ${Object.keys(V).filter((k) => Array.isArray(V[k])).map((k) => `${k} ${V[k].length}`).join(", ")}`);

// The witnesses as the SDK sends them (#370): each input's path to the root, from a PoolTree of
// the leaves appended one at a time, instead of every leaf. Written beside the others for the CLI.
function pathWitness(file, name) {
  const w = JSON.parse(readFileSync(file, "utf8"));
  const cms = w.leaves.flatMap((line) => line.trim().split(/\s+/).slice(1));
  const tree = new seal.PoolTree();
  for (const cm of cms) tree.append([cm]);
  const m = tree.membership(cms.length, w.inIndex);
  check(tree.length === cms.length, `${name}: the tree holds the leaves`);
  tree.free();
  check(m.paths.length === w.inIndex.length && m.paths.every((p) => p.length === 32), `${name}: a path per input`);
  const { leaves, ...rest } = w;
  const path = join(out, `${name}-paths-witness.json`);
  writeFileSync(path, JSON.stringify({ ...rest, ...m }));
  return path;
}
const transactPaths = pathWitness(transactWitness, "transact");
const consolidatePaths = pathWitness(consolidateWitness, "consolidate");

// Transfer: output 0 pays toShares to toPre, output 1 is the change, output 2 the relayer's
// private fee note (feeShares to feePre).
const [tw, t] = prove("transact", seal.proveTransact, transactPaths);
check(t.method === "transact" && t.publicValues.length === 76 && t.cm.length === 3, "transact result shape");
check(t.calldata.startsWith("0x") && t.calldata.length > t.proof.length, "transact calldata");
check(JSON.stringify(t.publicValues) === JSON.stringify(t.pv), "publicValues = pv");
const totalIn = tw.in.reduce((s, n) => s + BigInt(n.shares), 0n);
check(BigInt(t.changeNote.shares) === totalIn - BigInt(tw.toShares) - BigInt(tw.feeShares ?? 0), "change note shares");
check(t.cm[1] === t.changeNote.cm, "change note is output 1");

// Masks and salts are fresh on every call (crypto.getRandomValues; docs/ZK.md §2, §10). The same
// witness proved again has the same nullifiers and fixed outputs (payment and fee note), and
// different trace, quotient and randomizer commitments: the first three 32-byte words of the
// proof (SPEC §0.8). Proved again from the witness of every leaf: the same root.
const t0 = performance.now();
const again = seal.proveTransact(readFileSync(transactWitness, "utf8"));
console.log(`transact again (every leaf): ${((performance.now() - t0) / 1000).toFixed(2)} s`);
check(again.root === t.root, "the leaves and the paths name the same root");
check(seal.verifyTransact(again.proof, again.publicValues), "the leaves witness proves");
check(JSON.stringify(again.nf) === JSON.stringify(t.nf), "same witness, same nullifiers");
check(again.cm[0] === t.cm[0] && again.cm[2] === t.cm[2], "same witness, same fixed outputs");
["trace", "quotient", "randomizer"].forEach((name, k) => {
  const word = (proof) => proof.slice(2 + 64 * k, 2 + 64 * (k + 1));
  check(word(again.proof) !== word(t.proof), `fresh masks and salts: ${name} commitment`);
});

// A batch slot of the same witness (P100_BATCH, actionHash = BATCH_TAG): the postcard
// ClientProof bytes, written as transact-batch.proof for `seal-stark batch-check --proof`.
const [, b] = prove("transact-batch", seal.proveBatch, transactPaths);
const BATCH_TAG = `0x${Buffer.from("seal/batch").toString("hex").padEnd(64, "0")}`;
check(b.method === "batch" && b.calldata === undefined && b.publicValues.length === 76, "batch slot shape");
check(b.actionHash === BATCH_TAG, "a batch slot binds BATCH_TAG");
check(JSON.stringify(b.nf) === JSON.stringify(t.nf) && b.cm[0] === t.cm[0], "a batch slot spends the same notes");
check(seal.verifyBatch(b.proof, b.publicValues), "verifyBatch accepts the slot");
check(!seal.verifyBatch(b.proof, [b.publicValues[0] ^ 1, ...b.publicValues.slice(1)]), "verifyBatch refuses a changed value");
check(!seal.verifyBatch(t.proof, t.publicValues), "verifyBatch refuses a direct proof");
writeFileSync(join(out, "transact-batch.proof"), Buffer.from(b.proof.slice(2), "hex"));

// Consolidation: 1..8 notes of one key into one.
const [cw, c] = prove("consolidate", seal.proveConsolidate, consolidatePaths);
check(c.method === "consolidate" && c.publicValues.length === 93, "consolidate result shape");
const merged = cw.in.reduce((s, n) => s + BigInt(n.shares), 0n);
check(BigInt(c.mergedNote.shares) === merged && c.cm === c.mergedNote.cm, "merged note");

// The native verifier (the relayer's, SPEC §5.7) accepts both proofs, and refuses a changed
// public value, the other relation's proof and a proof that is not hex.
check(seal.verifyTransact(t.proof, t.publicValues), "verifyTransact accepts the proof");
check(seal.verifyConsolidate(c.proof, c.publicValues), "verifyConsolidate accepts the proof");
check(!seal.verifyTransact(t.proof, [t.publicValues[0] ^ 1, ...t.publicValues.slice(1)]), "verifyTransact refuses a changed value");
check(!seal.verifyConsolidate(t.proof, t.publicValues), "verifyConsolidate refuses a transact proof");
check(refused(() => seal.verifyTransact("0xzz", t.publicValues)), "a proof that is not hex is refused");

// A bad witness is a JS error, not a panic.
let threw = false;
try {
  seal.proveTransact(JSON.stringify({ ...tw, toShares: (totalIn + 1n).toString() }));
} catch (e) {
  threw = /less than/.test(String(e));
}
check(threw, "an overspending witness is refused");
const wrong = structuredClone(tw);
wrong.paths[1][0] = wrong.paths[0][0];
check(refused(() => seal.proveTransact(JSON.stringify(wrong))), "a path that misses the root is refused");
check(refused(() => seal.proveTransact(JSON.stringify({ ...tw, leaves: ["0"] }))), "leaves and paths together are refused");
console.log("node wasm test passed");
