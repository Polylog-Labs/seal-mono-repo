/**
 * A deployment journal: the durable record of a broadcast, step by step.
 *
 * Every script that broadcasts deployment transactions, on a testnet or on
 * mainnet, records each step here and consults it first. A run that stops for
 * any reason (a dropped network, a crash, a closed laptop) is continued by
 * running the same command again: confirmed steps are reused, a step whose
 * transaction was sent but not yet seen is waited for, and only steps that
 * never left are sent. Nothing is deployed twice.
 *
 * The journal is written atomically (temporary file, then rename) before a
 * transaction is sent and again once it is confirmed, so it never claims less
 * than what reached the chain. A transaction signed locally (`submit`) is
 * recorded with its raw bytes before it is broadcast, so a crash between
 * signing and sending loses nothing: the same bytes are sent again.
 *
 * Confirmed steps record their block hash. `recheck` compares it with the
 * chain's current receipt; a step whose block was reorganized away is marked
 * unconfirmed again and is waited for (or re-broadcast) on the next run.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  Transaction,
  getAddress,
  type Provider,
  type TransactionReceipt,
  type TransactionRequest,
  type TransactionResponse,
} from "ethers";
import { retry, sleep } from "./deploy-chain.ts";

export const JOURNAL_FILE = "deployment-journal.json";
export const JOURNAL_KIND = "seal-deployment-journal-v1";

export type JournalStep = {
  step: string;
  /** A contract deployment or a call on a deployed contract. */
  kind: "deploy" | "call";
  /** The contract deployed, or the contract called. */
  contract?: string;
  /** For deployments, the created contract once confirmed. */
  address?: string;
  /** `signed`: recorded, not yet known to have reached an endpoint. */
  status: "signed" | "sent" | "confirmed";
  hash: string;
  nonce?: number;
  /** The signed transaction, kept so it can be sent again unchanged. */
  raw?: string;
  signedAt?: string;
  sentAt: string;
  confirmedAt?: string;
  block?: number;
  blockHash?: string;
  /** Confirmations the receipt had when the step was recorded as confirmed. */
  confirmations?: number;
  gasUsed?: string;
  /** Blocks that once included this step and were later reorganized away. */
  reorged?: { block: number; blockHash?: string; detectedAt: string }[];
};

export type JournalRecord = {
  kind: typeof JOURNAL_KIND;
  chainId: number;
  deployer: string;
  /** Names what is being deployed, so another plan's journal is never reused. */
  plan: string;
  /** The source the run was started from. */
  commit?: string;
  /** Where it is sent, e.g. the live chain or one fork, so a fork's journal never continues on the chain. */
  target?: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  steps: JournalStep[];
};

const now = () => new Date().toISOString();

export async function writeAtomic(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Reconcile a saved signature with the operation and current operator limits before reuse. */
export function checkSavedDeployment(
  step: JournalStep,
  tx: TransactionRequest,
  deployer: string,
  chainId: bigint,
  maxFee: bigint,
) {
  assert.ok(step.raw, "Deployment step is missing its signed bytes");
  const signed = Transaction.from(step.raw);
  assert.equal(signed.hash, step.hash, "Signed deployment hash mismatch");
  assert.equal(signed.from, getAddress(deployer), "Deployment signer mismatch");
  assert.equal(signed.chainId, chainId, "Deployment chain mismatch");
  assert.equal(signed.nonce, step.nonce, "Deployment nonce mismatch");
  assert.equal(signed.type, 2, "Expected a signed fee-market deployment");
  assert.equal(signed.data, tx.data);
  assert.equal(signed.to, tx.to ?? null);
  assert.equal(signed.value, BigInt(tx.value ?? 0));
  if (step.status !== "confirmed")
    assert.ok(
      signed.maxFeePerGas !== null && signed.maxFeePerGas <= maxFee,
      "Saved transaction exceeds the per-gas ceiling",
    );
}

/** Hold the kernel lock on the directory itself. Closing the handle or exiting releases it. */
export async function lockDeploymentRun(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const handle = await open(directory, "r");
  try {
    // fd 3 shares the parent's open file description. Never unlink or replace a lock file.
    const lock = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        [
          "import fcntl, sys",
          "try: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
          "except BlockingIOError: sys.exit(75)",
        ].join("\n"),
      ],
      { stdio: ["ignore", "ignore", "pipe", handle.fd], encoding: "utf8" },
    );
    if (lock.error) throw lock.error;
    assert.notEqual(
      lock.status,
      75,
      "Another process holds the deployment journal",
    );
    assert.equal(
      lock.status,
      0,
      "Cannot lock the deployment directory: " + lock.stderr,
    );
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export class DeploymentJournal {
  readonly path: string;
  readonly record: JournalRecord;
  private readonly provider: Provider;
  private constructor(path: string, record: JournalRecord, provider: Provider) {
    this.path = path;
    this.record = record;
    this.provider = provider;
  }

  /**
   * Opens the journal in `directory`, creating it on the first run. A journal
   * from another chain, deployer or plan is refused rather than continued.
   */
  static async open(
    directory: string,
    provider: Provider,
    identity: Pick<
      JournalRecord,
      "chainId" | "deployer" | "plan" | "commit" | "target"
    >,
  ) {
    const path = resolve(directory, JOURNAL_FILE);
    await mkdir(dirname(path), { recursive: true });
    let record: JournalRecord;
    try {
      record = JSON.parse(await readFile(path, "utf8"));
      assert.equal(record.kind, JOURNAL_KIND, `${path} is not a journal`);
      assert.equal(
        record.chainId,
        identity.chainId,
        "Journal is for another chain",
      );
      assert.equal(
        record.deployer.toLowerCase(),
        identity.deployer.toLowerCase(),
        "Journal is for another deployer",
      );
      assert.equal(record.plan, identity.plan, "Journal is for another plan");
      assert.equal(
        record.target,
        identity.target,
        "Journal is for another target",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const started = now();
      record = {
        kind: JOURNAL_KIND,
        ...identity,
        startedAt: started,
        updatedAt: started,
        steps: [],
      };
    }
    const journal = new DeploymentJournal(path, record, provider);
    await journal.save();
    return journal;
  }

  get confirmed() {
    return this.record.steps.filter((step) => step.status === "confirmed")
      .length;
  }

  find(step: string) {
    return this.record.steps.find((entry) => entry.step === step);
  }

  private async save() {
    this.record.updatedAt = now();
    await writeAtomic(this.path, this.record);
  }

  /**
   * Runs `step` once across every attempt. `send` is only called when the
   * journal has no transaction for this step; otherwise the recorded one is
   * waited for and its receipt returned.
   */
  async step(
    step: string,
    kind: JournalStep["kind"],
    contract: string | undefined,
    send: () => Promise<TransactionResponse>,
    confirmations = 1,
  ): Promise<TransactionReceipt> {
    let entry = this.find(step);
    if (!entry) {
      const response = await send();
      entry = {
        step,
        kind,
        contract,
        status: "sent",
        hash: response.hash,
        sentAt: now(),
      };
      this.record.steps.push(entry);
      await this.save();
    }
    return this.confirm(entry, kind, contract, confirmations);
  }

  /**
   * Like `step`, for a transaction signed here: `sign` runs only when the
   * journal has no transaction for this step, and its raw bytes are saved
   * before `broadcast` sends them. A step left `signed` by an interrupted run is
   * sent again with the same bytes (the same hash and nonce), never re-signed.
   */
  async submit(
    step: string,
    kind: JournalStep["kind"],
    contract: string | undefined,
    {
      sign,
      broadcast,
    }: {
      sign: () => Promise<{ hash: string; raw: string; nonce: number }>;
      broadcast: (raw: string) => Promise<void>;
    },
    confirmations = 1,
    timeoutMs = 600_000,
  ): Promise<TransactionReceipt> {
    let entry = this.find(step);
    if (!entry) {
      const signed = await sign();
      entry = {
        step,
        kind,
        contract,
        status: "signed",
        hash: signed.hash,
        nonce: signed.nonce,
        raw: signed.raw,
        signedAt: now(),
        sentAt: now(),
      };
      this.record.steps.push(entry);
      await this.save();
    }
    if (entry.status !== "confirmed" && entry.raw) {
      // Unknown to the endpoint: never sent, dropped, or reorganized out.
      const hash = entry.hash;
      if (!(await retry(() => this.provider.getTransaction(hash)))) {
        await broadcast(entry.raw);
      }
      if (entry.status === "signed") {
        entry.status = "sent";
        entry.sentAt = now();
        await this.save();
      }
    }
    return this.confirm(entry, kind, contract, confirmations, timeoutMs);
  }

  private async confirm(
    entry: JournalStep,
    kind: JournalStep["kind"],
    contract: string | undefined,
    confirmations: number,
    timeoutMs = 600_000,
  ) {
    const { step } = entry;
    // A reorg can replace a block at the same height. Poll receipts even when
    // no new block event arrives, including when a lagging RPC catches up.
    const deadline = Date.now() + timeoutMs;
    let receipt: TransactionReceipt | null;
    for (;;) {
      receipt = await retry(() =>
        this.provider.getTransactionReceipt(entry.hash),
      );
      if (
        receipt &&
        (confirmations <= 1 ||
          (await retry(() => this.provider.getBlockNumber())) >=
            receipt.blockNumber + confirmations - 1)
      )
        break;
      const remaining = deadline - Date.now();
      assert.ok(
        remaining > 0,
        `${step}: ${entry.hash} has not confirmed. Resume with the same journal.`,
      );
      await sleep(Math.min(remaining, confirmations === 1 ? 500 : 4000));
    }
    if (entry.status === "confirmed")
      assert.ok(
        entry.block === receipt.blockNumber &&
          entry.blockHash === (receipt.blockHash ?? undefined),
        `${step}: confirmation changed. Recheck the journal.`,
      );
    assert.equal(receipt.status, 1, `${step} reverted (${entry.hash})`);
    entry.kind = kind;
    entry.contract ??= contract;
    if (entry.status !== "confirmed") {
      entry.status = "confirmed";
      entry.confirmedAt = now();
      entry.block = receipt.blockNumber;
      entry.blockHash = receipt.blockHash ?? undefined;
      entry.confirmations = confirmations;
      entry.gasUsed = receipt.gasUsed.toString();
      if (kind === "deploy")
        entry.address = receipt.contractAddress ?? undefined;
      await this.save();
    }
    return receipt;
  }

  /**
   * Re-reads the receipt of every confirmed step (or those confirmed at or
   * after `fromBlock`) and compares its block hash with the one recorded. A
   * step whose block was replaced is marked unconfirmed, so the next `step` or
   * `submit` waits for it again, or re-broadcasts its saved bytes. Returns the
   * steps that were reorganized.
   */
  async recheck(fromBlock = 0): Promise<string[]> {
    const reorganized: string[] = [];
    for (const entry of this.record.steps) {
      if (entry.status !== "confirmed" || (entry.block ?? 0) < fromBlock)
        continue;
      const receipt = await retry(() =>
        this.provider.getTransactionReceipt(entry.hash),
      );
      const canonical =
        receipt &&
        receipt.blockNumber === entry.block &&
        (!entry.blockHash ||
          (receipt.blockHash === entry.blockHash &&
            (await retry(() => this.provider.getBlock(entry.block!)))?.hash ===
              entry.blockHash));
      if (canonical) continue;
      (entry.reorged ??= []).push({
        block: entry.block!,
        blockHash: entry.blockHash,
        detectedAt: now(),
      });
      entry.status = entry.raw ? "signed" : "sent";
      delete entry.confirmedAt;
      delete entry.block;
      delete entry.blockHash;
      delete entry.confirmations;
      delete entry.gasUsed;
      reorganized.push(entry.step);
    }
    if (reorganized.length) {
      delete this.record.completedAt;
      await this.save();
    }
    return reorganized;
  }

  async complete() {
    this.record.completedAt = now();
    await this.save();
  }
}
