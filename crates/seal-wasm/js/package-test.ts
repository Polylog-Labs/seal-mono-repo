// Smoke test of the npm package @seal-pool/prover as a dependency (scripts/wasm-package.sh). Run
// from a project that installed the packed tarball: every entry is imported or resolved by the
// package name, as an app or the SDK would.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProver, loadHelpers } from "@seal-pool/prover";
import * as node from "@seal-pool/prover/node";

const { depositNote, proveConsolidate, proveTransact, rebuild } = node;

const NAME = "@seal-pool/prover";
// The all-zero-entropy BIP-39 phrase: 24 valid words with a valid checksum.
const WORDS = `${"abandon ".repeat(23)}art`;
const CHAIN_ID = 31337n;
const POOL = "0x00000000000000000000000000000000000e4001";

function check(cond, what) {
  if (!cond) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
}
const file = (specifier) => fileURLToPath(import.meta.resolve(specifier));
const throws = (fn, pattern) => {
  try {
    fn();
  } catch (e) {
    return e instanceof Error && pattern.test(e.message);
  }
  return false;
};

const root = dirname(file(`${NAME}/package.json`));
check(root.endsWith(join("node_modules", "@seal-pool", "prover")), `${NAME} resolves from node_modules`);
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// The promise API and its types.
check(typeof createProver === "function", "createProver is exported");
for (const types of ["prover.d.ts", "node.d.ts", "types.d.ts"]) {
  check(existsSync(join(root, types)), `${types} is packed`);
}
check(file(`${NAME}/types.d.ts`) === join(root, "types.d.ts"), "types.d.ts is exported");
const witnessTypes = readFileSync(join(root, "types.d.ts"), "utf8");
for (const t of ["TransactWitness", "ConsolidateWitness", "TransactResult", "ConsolidateResult"]) {
  check(witnessTypes.includes(`export interface ${t} `), `types.d.ts declares ${t}`);
}

// The worker entry and the two builds it loads.
const worker = readFileSync(file(`${NAME}/worker`), "utf8");
for (const build of ["pkg", "pkg-threads"]) {
  check(worker.includes(`./${build}/seal_wasm.js`), `the worker loads ${build}`);
  for (const f of ["seal_wasm.js", "seal_wasm.d.ts", "seal_wasm_bg.wasm"]) {
    check(existsSync(file(`${NAME}/${build}/${f}`)), `${build}/${f} is packed`);
  }
}
const threaded = file(`${NAME}/pkg-threads/seal_wasm.js`);
check(readFileSync(threaded, "utf8").includes("initThreadPool"), "the threaded build exports initThreadPool");
const snippets = join(dirname(threaded), "snippets");
const helpers = readdirSync(snippets).map((d) => join(snippets, d, "src", "workerHelpers.js"));
check(
  helpers.length === 1 && readFileSync(helpers[0], "utf8").includes("import('../../../seal_wasm.js')"),
  "the thread pool's worker helper imports the threaded module",
);

// The Node entry: the single-threaded build, instantiated on import.
const note = depositNote(WORDS, CHAIN_ID, POOL);
check(/^0x[0-9a-f]{64}$/.test(note.pre) && /^0x[0-9a-f]{64}$/.test(note.depositHint), "depositNote");
check(throws(() => rebuild(WORDS, CHAIN_ID, POOL, '{"positions": [], "logs": []}'), /no listed positions/), "rebuild");
check(throws(() => proveTransact("{}"), /./), "proveTransact refuses a bad witness");
check(throws(() => proveConsolidate("{}"), /./), "proveConsolidate refuses a bad witness");
// The synchronous helpers: in the Node entry, and from the browser entry's loadHelpers (here
// with the bytes of the single-threaded build, which a page fetches by URL).
const HELPERS = [
  "accountPk",
  "depositNote",
  "noteCommitment",
  "noteSecret",
  "nullifier",
  "pendPre",
  "pendingNullifier",
  "precommitment",
  "rebuild",
  "requestPre",
  "scope",
  "sparseMembership",
  "verifyConsolidate",
  "verifyTransact",
  "PoolTree",
];
const pk = node.accountPk(WORDS);
check(/^0x[0-9a-f]{64}$/.test(pk), "accountPk");
const loaded = await loadHelpers(readFileSync(file(`${NAME}/pkg/seal_wasm_bg.wasm`)));
for (const name of HELPERS) {
  check(typeof node[name] === "function" && typeof loaded[name] === "function", `${name} is exported`);
}
check(loaded.accountPk(WORDS) === pk, "loadHelpers: accountPk");
check(loaded.depositNote(WORDS, CHAIN_ID, POOL).pk === pk, "loadHelpers: depositNote");
check(loaded.verifyTransact("0x00", new Array(76).fill(0)) === false, "loadHelpers: verifyTransact refuses a bad proof");
const tree = new loaded.PoolTree();
tree.append([`0x${"00".repeat(31)}01`, `0x${"00".repeat(31)}02`]);
const m = tree.membership(2, [1]);
check(tree.length === 2 && m.paths.length === 1 && m.paths[0].length === 32, "PoolTree");
check(node.sparseMembership([0, 1], [`0x${"00".repeat(31)}01`, `0x${"00".repeat(31)}02`]).root === m.root, "sparseMembership");
const sc = loaded.scope(CHAIN_ID, POOL);
check(JSON.stringify(sc) === JSON.stringify(node.scope(CHAIN_ID, POOL)) && sc.length === 5, "scope");
const blind = node.noteSecret(WORDS, CHAIN_ID, POOL, "request.rho", "0x000102030405060708090a0b0c0d0e0f", 0);
check(node.precommitment(pk, blind) === node.requestPre(WORDS, CHAIN_ID, POOL, "0x000102030405060708090a0b0c0d0e0f"), "requestPre");
for (const t of ["NoteSecretKind"]) check(witnessTypes.includes(`export type ${t} `), `types.d.ts declares ${t}`);
const proverTypes = readFileSync(join(root, "prover.d.ts"), "utf8");
check(proverTypes.includes("export function loadHelpers("), "prover.d.ts declares loadHelpers");

console.log(`package test passed: ${NAME}@${version}`);
