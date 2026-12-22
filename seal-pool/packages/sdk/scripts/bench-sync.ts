/**
 * Times a wallet's sync on a synthetic pool of about 100k leaves (`TestPool`): the first sync, a
 * reload, a sync with nothing new and one with a new block, each followed by the 14 reads of the
 * account's notes an app refresh makes, and counts the relayer requests memo scanning makes. Run
 * it on a build of the SDK (default this package's `dist`, after `npm run build`):
 *
 *   node --experimental-strip-types seal-pool/packages/sdk/scripts/bench-sync.ts [sdk-root] [leaves]
 *
 * Passing another checkout's SDK (with `src/stark/testPool.ts` copied in and built) times that
 * build on the same pool.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = join(import.meta.dirname, "..");
const root = resolve(process.argv[2] ?? here);
const LEAVES = Number(process.argv[3] ?? 100_000);
const sdk = await import(pathToFileURL(join(root, "dist/stark/index.js")).href);
const { TestPool } = await import(
  pathToFileURL(join(root, "dist/stark/testPool.js")).href
);
const pkg = join(here, "../../../releases/prover/seal-wasm/pkg/");
const h = await import(pathToFileURL(join(pkg, "seal_wasm.js")).href);
h.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });

const WORDS =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
};
const pool = new TestPool({
  helpers: h,
  words: WORDS,
  chainId: CHAIN,
  pool: POOL,
  position: USDC.id,
  token: USDC.token,
  seed: 42,
});

// The relayer's memos, by hash and as a feed of 500 a page, counting requests.
const memos = sdk.memoryMemoStore();
const fed: {
  sequence: number;
  memoHash: string;
  block: number;
  memo: string;
}[] = [];
const requests = { get: 0, feed: 0 };
const store = {
  get: async (hash: string) => {
    requests.get++;
    return memos.get(hash);
  },
  put: (memo: string) => memos.put(memo),
  feed: async (after: number, limit: number) => {
    requests.feed++;
    const next = fed.filter((e) => e.sequence > after);
    const taken = next.slice(0, Math.min(limit, 500));
    return {
      entries: taken,
      next: taken.at(-1)?.sequence ?? after,
      hasMore: next.length > taken.length,
      head: fed.at(-1)?.sequence ?? 0,
    };
  },
};
async function publish(memo: string, block: number) {
  await memos.put(memo);
  fed.push({
    sequence: fed.length + 1,
    memoHash: sdk.memoHash(memo),
    block,
    memo,
  });
}

const historyStore = sdk.memoryHistoryStore();
const state = sdk.emptyPositionWalletState(CHAIN, POOL);
const open = () =>
  new sdk.PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 1,
    positions: [USDC],
    rpc: pool.provider,
    words: WORDS,
    helpers: h,
    prove: () => {
      throw new Error("no proofs");
    },
    state,
    save: async () => {},
    historyStore,
    memos: store,
  });
const address = open().paymentAddress();

// Each block: 8 deposits and 8 actions by others (32 leaves), a root; now and then the account's
// own deposits and splits, someone's memo, a payment to the account.
const held: { nf: string }[] = [];
let block = 0;
function addBlock() {
  for (let i = 0; i < 8; i++) pool.otherDeposit();
  for (let i = 0; i < 8; i++) pool.otherTransact();
  if (block % 60 === 0) held.push(pool.deposit(100n + BigInt(block)));
  if (block % 150 === 75 && held.length > 2)
    held.push(...pool.split(held.splice(0, 2), 30n, 5n));
  pool.commit();
}
const built = performance.now();
while (pool.leafCount < LEAVES) {
  addBlock();
  if (block % 4 === 0) {
    const other = pool.otherMemo();
    await publish(other.memo, other.block);
  }
  if (block % 300 === 150) {
    const paid = pool.directPayment(address, 7n, sdk.randomBlind());
    await publish(paid.memo, paid.block);
  }
  pool.mine();
  block++;
}
const setup = performance.now() - built;

const ms = (t: number) => Math.round(performance.now() - t);
async function measure(label: string, wallet = open()) {
  const before = { ...requests };
  const start = performance.now();
  const view = await wallet.sync();
  const synced = ms(start);
  const first = performance.now();
  const notes = wallet.notes(view);
  const once = ms(first);
  const reads = performance.now();
  for (let i = 0; i < 14; i++) wallet.notes(view);
  const refresh = ms(reads);
  return {
    label,
    "sync ms": synced,
    "first notes() ms": once,
    "14 notes() ms": refresh,
    "total ms": synced + once + refresh,
    "memo GETs": requests.get - before.get,
    "feed pages": requests.feed - before.feed,
    notes: notes.length,
    spendable: wallet.spendable(view, USDC.id).length,
    leaves: view.leafCount ?? view.leaves.length,
    logs: view.logCount ?? view.logs.length,
  };
}

const rows = [];
const wallet = open();
rows.push(await measure("first sync (restore)", wallet));
pool.mine();
rows.push(await measure("next poll, one empty block", wallet));
addBlock();
pool.mine();
rows.push(await measure("next poll, one block of 17 logs", wallet));
rows.push(await measure("page reload (stored history)"));
console.log(
  JSON.stringify({
    sdk: root,
    leaves: pool.leafCount,
    logs: rows[0].logs,
    blocks: pool.head,
    memos: fed.length,
    setupMs: Math.round(setup),
  }),
);
console.table(rows);
