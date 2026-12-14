import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  Wallet,
  keccak256,
  type Provider,
  type TransactionResponse,
} from "ethers";
import {
  DeploymentJournal,
  JOURNAL_FILE,
  lockDeploymentRun,
  checkSavedDeployment,
  type JournalStep,
} from "../../lib/deploy-journal.ts";

const identity = {
  chainId: 11155111,
  deployer: "0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6",
  plan: "test-plan",
};

/** A chain that mines whatever was sent, and can be told a hash failed. */
function chain() {
  const mined = new Map<string, { status: number; address?: string }>();
  let nonce = 0;
  const provider = {
    async waitForTransaction(hash: string) {
      const outcome = mined.get(hash);
      if (!outcome) return null;
      return {
        status: outcome.status,
        blockNumber: 100 + [...mined.keys()].indexOf(hash),
        gasUsed: 21000n,
        contractAddress: outcome.address ?? null,
      };
    },
  } as unknown as Provider;
  const send = (address?: string) => async () => {
    const hash = `0x${(++nonce).toString(16).padStart(64, "0")}`;
    mined.set(hash, { status: 1, address });
    return { hash } as TransactionResponse;
  };
  return { provider, send, mined, sent: () => nonce };
}

test("a resumed signature must match the recorded step and the current gas ceiling", async () => {
  const signer = Wallet.createRandom();
  const tx = {
    type: 2,
    nonce: 0,
    chainId: 1n,
    gasLimit: 100000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
    data: "0x6000",
  };
  const raw = await signer.signTransaction(tx);
  const step: JournalStep = {
    step: "test",
    kind: "deploy",
    status: "signed",
    sentAt: "",
    hash: keccak256(raw),
    raw,
    nonce: 0,
  };
  checkSavedDeployment(step, tx, signer.address, 1n, 10n);
  assert.throws(
    () => checkSavedDeployment(step, tx, signer.address, 1n, 9n),
    /per-gas ceiling/,
  );
  assert.throws(
    () =>
      checkSavedDeployment({ ...step, nonce: 1 }, tx, signer.address, 1n, 10n),
    /nonce mismatch/,
  );
  assert.throws(
    () => checkSavedDeployment(step, tx, signer.address, 2n, 10n),
    /chain mismatch/,
  );
  checkSavedDeployment(
    { ...step, status: "confirmed" },
    tx,
    signer.address,
    1n,
    9n,
  );
});

test("a held deployment directory excludes another writer and can be reopened", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "seal-deploy-lock-"));
  const holder = await lockDeploymentRun(directory);
  try {
    await assert.rejects(lockDeploymentRun(directory), /Another process holds/);
  } finally {
    await holder.close();
  }
  await (await lockDeploymentRun(directory)).close();
});

test("a deployment can resume after the lock holder exits without cleanup", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "seal-deploy-exit-"));
  const module = new URL("../../lib/deploy-journal.ts", import.meta.url);
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `const { lockDeploymentRun } = await import(process.argv[1]);
       const lock = await lockDeploymentRun(process.argv[2]);
       process.exit(17);`,
      module.href,
      directory,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(child.status, 17, child.stderr);
  await (await lockDeploymentRun(directory)).close();
});

test("records each step once and reuses it on the next run", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const { provider, send, sent } = chain();
  const first = await DeploymentJournal.open(directory, provider, identity);
  const receipt = await first.step(
    "Pool",
    "deploy",
    "SealPool",
    send("0xPool"),
  );
  assert.equal(receipt.contractAddress, "0xPool");
  await first.step("Register USDC", "call", "SealPool", send());
  assert.equal(sent(), 2);

  // A new process, after a crash: nothing is sent again.
  const second = await DeploymentJournal.open(directory, provider, identity);
  assert.equal(second.confirmed, 2);
  await second.step("Pool", "deploy", "SealPool", send("0xOther"));
  await second.step("Register USDC", "call", "SealPool", send());
  assert.equal(sent(), 2);

  await second.complete();
  const saved = JSON.parse(
    await readFile(resolve(directory, JOURNAL_FILE), "utf8"),
  );
  assert.ok(Number.isFinite(Date.parse(saved.completedAt)));
  assert.deepEqual(
    saved.steps.map(({ step, status, address }: any) => [
      step,
      status,
      address,
    ]),
    [
      ["Pool", "confirmed", "0xPool"],
      ["Register USDC", "confirmed", undefined],
    ],
  );
  assert.ok(saved.steps.every((step: any) => step.sentAt && step.confirmedAt));
});

test("waits for a step that was sent but not yet confirmed", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const { provider, send, sent } = chain();
  const journal = await DeploymentJournal.open(directory, provider, identity);
  const response = await send("0xLate")();
  // The process died between sending and confirming.
  const path = resolve(directory, JOURNAL_FILE);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.steps.push({
    step: "Late",
    kind: "deploy",
    status: "sent",
    hash: response.hash,
    sentAt: new Date().toISOString(),
  });
  await writeFile(path, JSON.stringify(record));
  const resumed = await DeploymentJournal.open(directory, provider, identity);
  const receipt = await resumed.step("Late", "deploy", "X", send("0xNew"));
  assert.equal(receipt.contractAddress, "0xLate");
  assert.equal(sent(), 1);
  assert.equal(resumed.find("Late")?.status, "confirmed");
  void journal;
});

test("refuses a journal from another chain, deployer or plan", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const { provider } = chain();
  await DeploymentJournal.open(directory, provider, identity);
  for (const change of [
    { chainId: 1 },
    { deployer: "0x0000000000000000000000000000000000000001" },
    { plan: "another-plan" },
  ])
    await assert.rejects(
      DeploymentJournal.open(directory, provider, { ...identity, ...change }),
    );
});

test("a reverted step stops the run instead of being skipped", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const { provider, send, mined } = chain();
  const journal = await DeploymentJournal.open(directory, provider, identity);
  const failing = async () => {
    const response = await send()();
    mined.set(response.hash, { status: 0 });
    return response;
  };
  await assert.rejects(journal.step("Bad", "call", "X", failing), /reverted/);
  assert.equal(journal.find("Bad")?.status, "sent");
});

/** A chain whose blocks can be replaced, for signed steps and reorgs. */
function reorgChain() {
  const pool = new Map<string, string>(); // hash -> raw, known to the endpoint
  const mined = new Map<string, { block: number; blockHash: string }>();
  const canonical = new Map<number, string>();
  let height = 100;
  const provider = {
    async getTransaction(hash: string) {
      return pool.has(hash) || mined.has(hash) ? { hash } : null;
    },
    async waitForTransaction(hash: string) {
      if (!mined.has(hash) && pool.has(hash)) {
        const block = ++height;
        const blockHash = `0xb${block}`;
        canonical.set(block, blockHash);
        mined.set(hash, { block, blockHash });
      }
      const where = mined.get(hash);
      if (!where) return null;
      return {
        status: 1,
        blockNumber: where.block,
        blockHash: where.blockHash,
        gasUsed: 21000n,
        contractAddress: null,
      };
    },
    async getTransactionReceipt(hash: string) {
      const where = mined.get(hash);
      return where
        ? { blockNumber: where.block, blockHash: where.blockHash }
        : null;
    },
    async getBlock(number: number) {
      return { hash: canonical.get(number) };
    },
  } as unknown as Provider;
  let broadcasts = 0;
  const broadcast = async (raw: string) => {
    broadcasts++;
    pool.set(`0x${raw.slice(4)}`, raw);
  };
  /** Drops the block holding `hash` and the transaction with it. */
  const reorg = (hash: string) => {
    const where = mined.get(hash)!;
    canonical.set(where.block, `0xother${where.block}`);
    mined.delete(hash);
    pool.delete(hash);
  };
  return { provider, broadcast, reorg, broadcasts: () => broadcasts };
}

const signed = (n: number) => {
  const raw = `0xaa${n.toString(16).padStart(62, "0")}`;
  return { raw, hash: `0x${raw.slice(4)}`, nonce: n };
};

test("a signed step is saved before broadcast and re-sent with the same bytes", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const { provider, broadcast, broadcasts } = reorgChain();
  const first = await DeploymentJournal.open(directory, provider, identity);
  let signings = 0;
  // The process dies after signing and saving, before the bytes reach anyone.
  await assert.rejects(
    first.submit("Pool", "deploy", "SealPool", {
      sign: async () => (signings++, signed(1)),
      broadcast: async () => {
        throw new Error("EADDRNOTAVAIL");
      },
    }),
    /EADDRNOTAVAIL/,
  );
  assert.equal(first.find("Pool")?.status, "signed");
  const resumed = await DeploymentJournal.open(directory, provider, identity);
  const receipt = await resumed.submit(
    "Pool",
    "deploy",
    "SealPool",
    {
      sign: async () => (signings++, signed(2)),
      broadcast,
    },
    2,
  );
  assert.equal(signings, 1, "never signed twice");
  assert.equal(broadcasts(), 1);
  assert.equal(receipt.blockHash, resumed.find("Pool")?.blockHash);
  assert.equal(resumed.find("Pool")?.confirmations, 2);
  assert.equal(resumed.find("Pool")?.hash, signed(1).hash);
});

test("recheck finds a reorganized step and the next run sends it again", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const chain = reorgChain();
  const journal = await DeploymentJournal.open(
    directory,
    chain.provider,
    identity,
  );
  const send = { sign: async () => signed(7), broadcast: chain.broadcast };
  await journal.submit("Registry", "deploy", "ProfileVerifierRegistry", send);
  const before = journal.find("Registry")!.blockHash;
  assert.deepEqual(await journal.recheck(), []);

  chain.reorg(signed(7).hash);
  assert.deepEqual(await journal.recheck(), ["Registry"]);
  const entry = journal.find("Registry")!;
  assert.equal(entry.status, "signed");
  assert.equal(entry.reorged?.[0].blockHash, before);

  await journal.submit("Registry", "deploy", "ProfileVerifierRegistry", {
    sign: async () => assert.fail("must not re-sign"),
    broadcast: chain.broadcast,
  });
  assert.equal(chain.broadcasts(), 2);
  assert.equal(journal.find("Registry")?.status, "confirmed");
  assert.notEqual(journal.find("Registry")?.blockHash, before);
});

test("a journal for a fork never continues on the chain", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "journal-"));
  const { provider } = chain();
  await DeploymentJournal.open(directory, provider, {
    ...identity,
    target: "fork:1:0xabc",
  });
  await assert.rejects(
    DeploymentJournal.open(directory, provider, {
      ...identity,
      target: "chain:11155111",
    }),
    /another target/,
  );
});
