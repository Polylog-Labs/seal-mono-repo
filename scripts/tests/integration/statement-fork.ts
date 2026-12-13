/**
 * Account statements (docs/guides/STATEMENTS.md) against the hash-based SealPool on a local Anvil
 * fork of Ethereum mainnet, with real key proofs from the pinned Node prover:
 *  1. Alice deposits USDC twice, pays Bob a reclaimable payment and a direct payment, and withdraws
 *     to a public address; Bob claims the reclaimable payment.
 *  2. Alice's and Bob's statements are built, written to PDF, read back and verified: every row
 *     is derived from the chain, and the rows match what happened.
 *     A date range retains the notes behind the balance.
 *  3. Changed notes, audience, proofs, deployment and block each fail the expected check.
 * Writes the PDFs to `.local/statement-fork/` and `SEAL_STATEMENT_FIXTURE` (when set) with a
 * statement and its expected verification, for the app's specs.
 *
 * Upstream RPC: `ETHEREUM_MAINNET_RPC`, else the Ethereum profile's `publicRpc`.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { JsonRpcProvider, Wallet, ZeroHash, parseEther, parseUnits, toQuantity } from "ethers";
import {
  PositionWallet,
  buildStatement,
  memoryMemoStore,
  nodeProve,
  positionId,
  readStatementFile,
  rowsInScope,
  statementPdf,
  verifyStatement,
  type Statement,
  type StatementScope,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { fundLocalToken } from "../../lib/local-funding.ts";
import { freePort } from "../../lib/local-postgres.ts";
import { FORK_ASSETS, FORK_CHAIN_ID, MAINNET, devKey } from "../../lib/position-fork.ts";
import { deployLocalSealPool, sealListings } from "../../lib/seal-deployment.ts";

const root = process.cwd();
const directory = resolve(root, ".local/statement-fork");
const ALICE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const BOB =
  "absurd document sheriff demise dress october topic angry exact priority boat stay bleak divert boss raw option best history hunt unable toy exhaust face";
const USDC = FORK_ASSETS.find((a) => a.symbol === "USDC")!;

type Prover = StarkHelpers & Parameters<typeof nodeProve>[0];
const pkg = join(root, "releases/prover/seal-wasm/pkg/");
const prover = (await import(pathToFileURL(join(pkg, "seal_wasm.js")).href)) as Prover & {
  initSync(o: { module: Uint8Array }): unknown;
};
prover.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });

const profile = JSON.parse(await readFile("seal-pool/packages/contracts/deployments/profiles/ethereum.json", "utf8"));
const upstream = process.env.ETHEREUM_MAINNET_RPC ?? profile.publicRpc;
const source = new JsonRpcProvider(upstream, 1, { staticNetwork: true, batchMaxCount: 1 });
const forkBlock = process.env.STARK_SDK_FORK_BLOCK
  ? Number(process.env.STARK_SDK_FORK_BLOCK)
  : (await source.getBlockNumber()) - 2;
assert.ok(Number.isSafeInteger(forkBlock) && forkBlock > 0);
source.destroy();
await mkdir(join(directory, "anvil-home"), { recursive: true, mode: 0o700 });
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: upstream,
  forkBlock,
  hardfork: profile.deployment.hardfork,
  chainId: FORK_CHAIN_ID,
  port: await freePort(),
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: join(directory, "anvil-home") },
});
const rpc = new JsonRpcProvider(anvil.url, FORK_CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
rpc.pollingInterval = 100;

try {
  const keys = [0, 1, 2].map((i) => new Wallet(devKey(i)).address);
  for (const address of keys) {
    await rpc.send("anvil_setCode", [address, "0x"]);
    await rpc.send("anvil_setBalance", [address, toQuantity(parseEther("1000"))]);
  }
  const { contracts, config } = await deployLocalSealPool(rpc, root, {
    listings: sealListings([{ symbol: "USDC", address: USDC.address, decimals: USDC.decimals, modes: ["idle"] }], MAINNET.weth),
    aavePool: MAINNET.aavePool,
    weth: MAINNET.weth,
  });
  const USDC_IDLE = positionId(USDC.address, "idle");
  const memos = memoryMemoStore();
  const adapters = {
    intent: contracts.intentAdapter,
    rfq: contracts.rfqAdapter,
    convert: contracts.convertAdapter,
    deposit: contracts.depositAdapter,
    depositAddressFactory: contracts.depositAddressFactory,
  };
  const wallet = (words: string) =>
    new PositionWallet({
      chainId: BigInt(FORK_CHAIN_ID),
      pool: contracts.pool,
      deploymentBlock: config.deploymentBlock,
      positions: config.positions,
      adapters,
      rpc,
      words,
      helpers: prover,
      prove: nodeProve(prover),
      memos,
      save: async () => {},
    });
  const alice = wallet(ALICE);
  const bob = wallet(BOB);
  const aliceSigner = await rpc.getSigner(keys[1]);
  const bobSigner = await rpc.getSigner(keys[2]);

  console.log("== 1. activity");
  await fundLocalToken(rpc, anvil.url, USDC.address, keys[1], parseUnits("10000", 6));
  const needsKey = /A key proof needs an ordinary note/;
  await assert.rejects(buildStatement(alice), needsKey);
  await alice.deposit(aliceSigner, USDC_IDLE, parseUnits("1000", 6), 1n);
  await alice.deposit(aliceSigner, USDC_IDLE, parseUnits("500", 6), 1n);
  const pending = await alice.transfer(aliceSigner, USDC_IDLE, parseUnits("100", 6), bob.paymentAddress());
  assert.equal((await bob.importPayment(pending.file)).onChain, true);
  // Bob can see the payment. Its public nullifier still cannot prove control of his key.
  await assert.rejects(buildStatement(bob), needsKey);
  await alice.directSend(aliceSigner, USDC_IDLE, parseUnits("50", 6), bob.paymentAddress());
  await alice.withdraw(aliceSigner, USDC_IDLE, parseUnits("200", 6), keys[0], 1n);
  await bob.claim(bobSigner, pending.commitment);
  await rpc.send("evm_mine", []);

  console.log("== 2. statements");
  const deployment = {
    chainId: BigInt(FORK_CHAIN_ID),
    pool: contracts.pool,
    deploymentBlock: config.deploymentBlock,
    contracts: {
      intentAdapter: contracts.intentAdapter,
      rfqAdapter: contracts.rfqAdapter,
      convertAdapter: contracts.convertAdapter,
      depositAdapter: contracts.depositAdapter,
      depositAddressFactory: contracts.depositAddressFactory,
    },
  };
  const screening = async () => ({
    revision: "0".repeat(40),
    checkedAt: Date.now(),
    isListed: (a: string) => a.toLowerCase() === keys[2].toLowerCase(),
  });
  const kinds = (s: { rows: { kind: string }[] }) => s.rows.map((r) => r.kind);
  const made = async (name: string, w: PositionWallet, scope?: StatementScope) => {
    const started = performance.now();
    const { statement, activity } = await buildStatement(w, {
      scope,
      audience: "Example Exchange",
      reference: "case 42",
      address: w.paymentAddress(),
      screening,
    });
    console.log(`   ${name}: ${statement.notes.length} notes, ${statement.proofs.length} key proofs, ${((performance.now() - started) / 1000).toFixed(1)} s`);
    const pdf = statementPdf(statement, activity, { positions: config.positions, network: "Local fork" });
    await writeFile(join(directory, `${name}.pdf`), pdf);
    const read = await readStatementFile(pdf);
    assert.deepEqual(read, statement);
    const result = await verifyStatement(read, rpc, { helpers: prover, deployment, screening });
    assert.ok(result.valid, result.checks.filter((c) => c.status === "failed").map((c) => c.text).join("\n"));
    assert.deepEqual(result.activity, activity, "the verifier derives the same activity");
    return { statement, activity, pdf };
  };
  const a = await made("alice", alice);
  assert.deepEqual(kinds(a.activity), ["deposit", "deposit", "sent", "sent", "withdrawal"]);
  assert.equal(a.activity.rows[0].funding?.[0].address, keys[1]);
  assert.equal(a.activity.rows[4].recipient, keys[0]);
  assert.equal(a.activity.rows[2].reclaimable?.[0].status, "claimed");
  assert.equal(a.activity.balances[0].shares, parseUnits("1150", 6).toString());
  // A live screening outage must leave the signed answers intact and the current ones unknown.
  const offline = await verifyStatement(a.statement, rpc, {
    helpers: prover,
    deployment,
    screening: async () => {
      throw new Error("Screening unavailable");
    },
  });
  assert.equal(offline.valid, true);
  assert.equal(offline.screening.now, undefined);
  assert.deepEqual(offline.screening.addresses, [{ address: keys[1], stated: false, now: undefined }]);
  const b = await made("bob", bob);
  assert.deepEqual(kinds(b.activity), ["received", "received", "internal"]);
  assert.equal(b.activity.balances[0].shares, parseUnits("150", 6).toString());

  // Select the withdrawal second. Include all notes it touches plus the
  // notes that still back the balance, even if they were created earlier.
  const time = a.activity.rows[4].time;
  const scope = { kind: "range", from: time, to: time } as const;
  const partial = await made("alice-range", alice, scope);
  const included = rowsInScope(a.activity, scope);
  const keep = new Set([
    ...included.flatMap((row) => row.notes),
    ...a.activity.balances.flatMap((balance) => balance.notes),
  ]);
  assert.ok(keep.size < a.statement.notes.length);
  assert.deepEqual(partial.statement.notes, a.statement.notes.filter((_, i) => keep.has(i)));
  assert.deepEqual(rowsInScope(partial.activity, scope).map((row) => row.transaction), included.map((row) => row.transaction));
  assert.equal(partial.activity.balances[0].shares, a.activity.balances[0].shares);

  console.log("== 3. statement verification");
  // An RPC or prover exception must fail the test. Only a negative verdict
  // with the expected reason demonstrates that a check ran.
  const rejects = async (what: string, reason: RegExp, change: (s: Statement) => void) => {
    const copy = structuredClone(a.statement);
    change(copy);
    const result = await verifyStatement(copy, rpc, { helpers: prover, deployment });
    assert.equal(result.valid, false, what);
    assert.equal(result.activity, undefined, what);
    const failure = result.checks.find((c) => c.status === "failed");
    assert.ok(failure, what);
    assert.match(failure.text, reason, what);
    console.log(`   ${what}: ${failure.text}`);
  };
  await rejects("no key proof", /has no key proof/, (s) => {
    s.proofs = [];
  });
  await rejects("unlisted position", /position this pool doesn’t list/, (s) => {
    s.notes[0].position = positionId(USDC.address, "aave");
  });
  await rejects("mismatched proof and note indices", /isn’t over the notes it names/, (s) => {
    assert.ok(s.proofs.length >= 2);
    s.proofs[0].notes = s.proofs[1].notes;
  });
  await rejects("changed shares", /doesn’t open to the commitment at leaf/, (s) => {
    const n = s.notes.find((x) => x.kind === "note")!;
    n.shares = (BigInt(n.shares) + 1n).toString();
  });
  await rejects("moved leaf", /doesn’t open to the commitment at leaf/, (s) => {
    s.notes.at(-1)!.leaf += 1;
  });
  await rejects("changed audience", /doesn’t sign this statement/, (s) => {
    s.audience = "Someone else";
  });
  await rejects("a dropped proof", /is in no key proof/, (s) => {
    s.proofs.shift();
  });
  await rejects("a proof of another statement", /doesn’t sign this statement/, (s) => {
    s.proofs[0] = { ...b.statement.proofs[0], notes: s.proofs[0].notes };
  });
  await rejects("a duplicate proof", /covers a note another proof covers/, (s) => {
    s.proofs.push(s.proofs[0]);
  });
  await rejects("another pool", /names another pool/, (s) => {
    s.deployment.pool = contracts.intentAdapter;
  });
  await rejects("another chain", /this check reads chain/, (s) => {
    s.deployment.chainId = (deployment.chainId + 1n).toString();
  });
  await rejects("changed block hash", /the chain reorganised/, (s) => {
    s.asOf.hash = ZeroHash;
  });
  if (process.env.SEAL_STATEMENT_FIXTURE)
    await writeFile(
      process.env.SEAL_STATEMENT_FIXTURE,
      JSON.stringify({ alice: Buffer.from(a.pdf).toString("base64") }),
    );
  console.log("\nStatements verified, and every tampered copy refused.");
} finally {
  await anvil.stop();
}
