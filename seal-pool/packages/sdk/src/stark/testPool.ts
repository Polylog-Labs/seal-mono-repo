/**
 * A synthetic pool for the SDK's tests and benchmarks: blocks of real `SealPool` logs (encoded with
 * the pool's ABI, decoded by `PoolHistory` as an RPC's would be), the account's own deposits and
 * actions with the hints its words open, spends, other accounts' noise, direct payments with
 * memos, and reorganisations. Not exported by the package.
 */
import {
  Log,
  ZeroHash,
  getBytes,
  hexlify,
  toBeHex,
  type Provider,
} from "ethers";
import { SEAL_POOL } from "./abi.js";
import { actionHint, memoHash, sealNoteMemo, wordKeys } from "./memo.js";
import { decodeSealAddress } from "./address.js";
import type { StarkHelpers } from "./types.js";

/** A deterministic generator: the same seed gives the same pool. */
export function generator(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    // xorshift32
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

/** 32 bytes whose eight big-endian words are canonical KoalaBear elements (a digest). */
export function digest(next: () => number): string {
  const words = Array.from({ length: 8 }, () =>
    (next() % 0x7f000000).toString(16).padStart(8, "0"),
  );
  return `0x${words.join("")}`;
}

interface Block {
  number: number;
  hash: string;
  timestamp: number;
  logs: Log[];
}

/** A note of the test account the pool holds. */
export interface PoolNote {
  cm: string;
  index: number;
  shares: bigint;
  nf: string;
}

export interface TestPoolOptions {
  helpers: StarkHelpers;
  words: string;
  chainId: bigint;
  pool: string;
  position: string;
  token: string;
  deploymentBlock?: number;
  seed?: number;
}

export class TestPool {
  readonly blocks: Block[] = [];
  readonly provider: Provider;
  /** Calls the provider answered. */
  readonly calls = { getLogs: 0, getBlock: 0 };
  private leaves = 0;
  private pending: Log[] = [];
  private fork = 0;
  private readonly next: () => number;
  private readonly keys;
  private readonly sk: number[];
  private readonly pk: string;
  private readonly scope: number[];
  constructor(readonly options: TestPoolOptions) {
    this.next = generator(options.seed);
    this.keys = wordKeys(options.words);
    const { helpers, chainId, pool } = options;
    this.sk = helpers.depositNote(this.keys.words, chainId, pool).sk;
    this.pk = helpers.accountPk(this.keys.words);
    this.scope = helpers.scope(chainId, pool);
    this.provider = {
      getBlock: async (tag: number | string) => {
        this.calls.getBlock++;
        const block =
          tag === "latest"
            ? this.blocks.at(-1)
            : this.blocks[Number(tag) - this.first];
        return block
          ? {
              number: block.number,
              hash: block.hash,
              timestamp: block.timestamp,
            }
          : null;
      },
      getLogs: async ({
        fromBlock,
        toBlock,
      }: {
        fromBlock: number;
        toBlock: number;
      }) => {
        this.calls.getLogs++;
        const out: Log[] = [];
        for (let n = Math.max(fromBlock, this.first); n <= toBlock; n++) {
          const block = this.blocks[n - this.first];
          if (!block) break;
          out.push(...block.logs);
        }
        return out;
      },
    } as unknown as Provider;
    this.mine();
    this.log("PositionRegistered", [options.position, options.token, 0]);
    this.mine();
  }
  private get first() {
    return this.options.deploymentBlock ?? 1;
  }
  get head() {
    return this.blocks.at(-1)!.number;
  }
  get leafCount() {
    return this.leaves;
  }

  private log(name: string, args: unknown[], tx?: string) {
    const block = this.blocks.length + this.first;
    this.pending.push(
      new Log(
        {
          ...SEAL_POOL.encodeEventLog(SEAL_POOL.getEvent(name)!, args),
          address: this.options.pool,
          blockNumber: block,
          blockHash: ZeroHash,
          transactionIndex: 0,
          transactionHash: tx ?? digest(this.next),
          index: this.pending.length,
          removed: false,
        },
        this.provider,
      ),
    );
  }

  /** Seals the logs so far into a block. */
  mine(count = 1) {
    for (let i = 0; i < count; i++) {
      const number = this.blocks.length + this.first;
      this.blocks.push({
        number,
        hash: toBeHex(
          BigInt(number) * 1_000_003n + BigInt(this.fork) * 7n + 1n,
          32,
        ),
        timestamp: 1_700_000_000 + number * 12,
        logs: this.pending,
      });
      this.pending = [];
    }
  }

  /** Drops the last `depth` blocks: the chain then grows again on another fork. */
  reorg(depth: number) {
    const dropped = this.blocks.splice(this.blocks.length - depth, depth);
    this.pending = [];
    this.fork++;
    for (const block of dropped)
      for (const log of block.logs) {
        const parsed = SEAL_POOL.parseLog(log);
        if (parsed?.name === "Deposit") this.leaves--;
        else if (parsed?.name === "Transact") this.leaves -= 3;
        else if (parsed?.name === "Consolidate") this.leaves--;
      }
  }

  private note(cm: string, index: number, shares: bigint): PoolNote {
    const { helpers } = this.options;
    return {
      cm,
      index,
      shares,
      nf: helpers.nullifier(this.sk, cm, index, this.scope).toLowerCase(),
    };
  }

  /** A deposit to the test account (its words rebuild it). */
  deposit(shares: bigint): PoolNote {
    const { helpers, words, chainId, pool, position } = this.options;
    const d = helpers.depositNote(words, chainId, pool);
    const cm = helpers.noteCommitment(position, shares.toString(), d.pre!);
    const index = this.leaves++;
    this.log("Deposit", [position, cm, index, shares, shares, d.depositHint!]);
    return this.note(cm.toLowerCase(), index, shares);
  }

  /** Someone else's deposit. */
  otherDeposit(shares = 7n) {
    const index = this.leaves++;
    this.log("Deposit", [
      this.options.position,
      digest(this.next),
      index,
      shares,
      shares,
      digest(this.next),
    ]);
  }

  /**
   * A split by the test account: spends `inputs` (their nullifiers), keeps `change` and
   * `own` as two new notes (output 1 and output 0).
   */
  split(
    inputs: PoolNote[],
    change: bigint,
    own: bigint,
    memo = ZeroHash,
  ): PoolNote[] {
    const { helpers, words, chainId, pool, position } = this.options;
    const nf0 = inputs[0]?.nf ?? digest(this.next);
    const nf1 = inputs[1]?.nf ?? digest(this.next);
    const owner = (slot: number) =>
      helpers.precommitment(
        this.pk,
        helpers.noteSecret(words, chainId, pool, "output.rho", nf0, slot),
      );
    const cm0 = helpers
      .noteCommitment(position, own.toString(), owner(0))
      .toLowerCase();
    const cm1 = helpers
      .noteCommitment(position, change.toString(), owner(1))
      .toLowerCase();
    const cm2 = digest(this.next);
    const hint = actionHint(
      this.keys.recoveryKey,
      chainId,
      pool,
      getBytes(nf0),
      [cm0, cm1, cm2].map((c) => getBytes(c)),
      "split",
      change,
      own,
    );
    const first = this.leaves;
    this.leaves += 3;
    this.log("Transact", [nf0, nf1, cm0, cm1, cm2, first, memo, hexlify(hint)]);
    return [this.note(cm0, first, own), this.note(cm1, first + 1, change)];
  }

  /** Someone else's transact; `spends` are nullifiers it spends (a note of the account's, say). */
  otherTransact(spends: string[] = [], memo = ZeroHash, cm0?: string) {
    const first = this.leaves;
    this.leaves += 3;
    this.log("Transact", [
      spends[0] ?? digest(this.next),
      spends[1] ?? digest(this.next),
      cm0 ?? digest(this.next),
      digest(this.next),
      digest(this.next),
      first,
      memo,
      digest(this.next),
    ]);
    return first;
  }

  /** A direct payment of `shares` to `address` (role 6) with its memo, by someone else. */
  directPayment(address: string, shares: bigint, blind: number[]) {
    const { helpers, chainId, pool, position } = this.options;
    const to = decodeSealAddress(address);
    const pre = helpers.precommitment(to.pk, blind);
    const cm = helpers
      .noteCommitment(position, shares.toString(), pre)
      .toLowerCase();
    const memo = sealNoteMemo(to.viewingKey, chainId, pool, {
      position,
      shares,
      precommitment: pre,
      blind,
    });
    const index = this.otherTransact([], memoHash(memo), cm);
    return { memo, cm, index, block: this.blocks.length + this.first };
  }

  /** A memo for no one (a payment to another account), with its log. */
  otherMemo() {
    const other = wordKeys(
      "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote",
    );
    const memo = sealNoteMemo(
      other.viewing.publicKey,
      this.options.chainId,
      this.options.pool,
      {
        position: this.options.position,
        shares: 1n,
        precommitment: digest(this.next),
      },
    );
    this.otherTransact([], memoHash(memo));
    return { memo, block: this.blocks.length + this.first };
  }

  /** A committed root over the leaves so far. */
  commit() {
    this.log("RootCommitted", [digest(this.next), this.leaves]);
  }
}
