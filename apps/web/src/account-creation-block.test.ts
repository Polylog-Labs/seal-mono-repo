import { describe, expect, it, vi } from "vitest";
import { toBeHex, type Provider } from "ethers";
import {
  CREATION_BLOCK_MARGIN,
  CREATION_BLOCK_STEP,
  readCreationBlock,
} from "./account-creation-block";
import { KDF_LIMITS } from "./account-file";
import { prepareNewAccount } from "./private-account";
import { appRecords, mergeAccountVault, mergeAppRecords } from "./storage";
import { accountStartBlock, verifiedStartBlock } from "./seal-wallet";
import type { AccountVault, Config } from "./types";

// The chain the app's RPC answers, and the order of block reads and word generation.
const chain = vi.hoisted(() => ({
  head: 120_000,
  fail: false,
  order: [] as string[],
}));
const hashOf = (number: number) => toBeHex(BigInt(number) * 7919n + 1n, 32);
const provider = {
  getBlock: async (tag: number | "latest") => {
    chain.order.push(`block:${tag}`);
    if (chain.fail) throw new Error("RPC down");
    const number = tag === "latest" ? chain.head : tag;
    return { number, hash: hashOf(number), timestamp: 1_700_000_000 + number };
  },
} as unknown as Pick<Provider, "getBlock">;
vi.mock("./rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rpc")>()),
  accountRpc: () => provider,
}));
vi.mock("./account-root", async (importOriginal) => {
  const original = await importOriginal<typeof import("./account-root")>();
  return {
    ...original,
    createRootPhrase: () => {
      chain.order.push("words");
      return original.createRootPhrase();
    },
  };
});

const config = {
  version: 1,
  local: false,
  chainId: 11155111,
  rpcUrl: "https://rpc.invalid",
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "creation-block-test",
  sealPool: {
    chainId: 11155111,
    pool: "0x00000000000000000000000000000000000000a1",
    deploymentBlock: 100,
  },
} as unknown as Config;
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";

async function created() {
  chain.order = [];
  chain.fail = false;
  return prepareNewAccount(config, password, { cost });
}

describe("an account's creation block", () => {
  it("is recorded for fresh words, from a rounded block read before they exist", async () => {
    const account = await created();
    const number = 2 * CREATION_BLOCK_STEP;
    expect(account.fresh).toBe(true);
    expect(account.vault.creationBlock).toEqual({
      chainId: config.chainId,
      deploymentId: config.deploymentId,
      number,
      hash: hashOf(number),
    });
    expect(chain.order).toEqual(["block:latest", `block:${number}`, "words"]);
    // It travels in the account document's app records, which every copy merges.
    expect(
      (appRecords(account.vault) as { creationBlock?: unknown }).creationBlock,
    ).toEqual(account.vault.creationBlock);
    expect(accountStartBlock(config, account.vault)).toBe(number);
    expect(await verifiedStartBlock(config, account.vault, provider)).toBe(
      number,
    );
  });

  it("is the last multiple deep enough and after the deployment", async () => {
    const at = async (head: number, deploymentBlock: number) => {
      const asked: unknown[] = [];
      const block = await readCreationBlock(
        {
          ...config,
          sealPool: { ...config.sealPool!, deploymentBlock },
        },
        {
          getBlock: async (tag) => {
            asked.push(tag);
            const number = tag === "latest" ? head : Number(tag);
            return { number, hash: hashOf(number) } as never;
          },
        },
      );
      return { number: block?.number, asked };
    };
    const step = CREATION_BLOCK_STEP;
    expect(await at(3 * step + CREATION_BLOCK_MARGIN, 100)).toEqual({
      number: 3 * step,
      asked: ["latest", 3 * step],
    });
    expect((await at(3 * step + CREATION_BLOCK_MARGIN - 1, 100)).number).toBe(
      2 * step,
    );
    // Never at or below the deployment: such an account reads from it, and asks for no block.
    for (const deployment of [2 * step, 2 * step + 1])
      expect(await at(3 * step - 1, deployment)).toEqual({
        number: undefined,
        asked: ["latest"],
      });
    expect((await at(10, 0)).number).toBeUndefined();
  });

  it("is never recorded for words a person brings: a restore reads from the deployment", async () => {
    const original = await created();
    chain.order = [];
    const restored = await prepareNewAccount(config, password, {
      cost,
      phrase: original.phrase,
    });
    expect(restored.fresh).toBe(false);
    expect(restored.vault.creationBlock).toBeUndefined();
    expect(chain.order).toEqual([]);
    expect(accountStartBlock(config, restored.vault)).toBeUndefined();
    expect(
      await verifiedStartBlock(config, restored.vault, provider),
    ).toBeUndefined();
  });

  it("is left out when the RPC fails or is slow, and the account reads from the deployment", async () => {
    chain.fail = true;
    const account = await prepareNewAccount(config, password, { cost });
    expect(account.vault.creationBlock).toBeUndefined();
    expect(accountStartBlock(config, account.vault)).toBeUndefined();
    chain.fail = false;

    vi.useFakeTimers();
    try {
      const slow = readCreationBlock(config, {
        getBlock: () => new Promise(() => {}),
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slow).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    // A deployment without a pool or an RPC has nothing to read.
    expect(
      await readCreationBlock({ ...config, sealPool: undefined }, provider),
    ).toBeUndefined();
    expect(
      await readCreationBlock({ ...config, rpcUrl: "" }, provider),
    ).toBeUndefined();
  });

  it("starts the wallet only while the chain holds the recorded block", async () => {
    const origin = (number: number, hash = hashOf(number)) =>
      ({
        creationBlock: {
          chainId: config.chainId,
          deploymentId: config.deploymentId,
          number,
          hash,
        },
      }) as Pick<AccountVault, "creationBlock">;
    const step = CREATION_BLOCK_STEP;
    expect(await verifiedStartBlock(config, origin(step), provider)).toBe(step);
    // A reset chain, or an RPC that answered wrongly when the account was made.
    expect(
      await verifiedStartBlock(config, origin(2 * step, hashOf(9)), provider),
    ).toBeUndefined();
    // An RPC that fails now: from the deployment, and asked again next time.
    const down = {
      getBlock: () => Promise.reject(new Error("down")),
    } as unknown as Pick<Provider, "getBlock">;
    expect(
      await verifiedStartBlock(config, origin(3 * step), down),
    ).toBeUndefined();
    expect(await verifiedStartBlock(config, origin(3 * step), provider)).toBe(
      3 * step,
    );
    // A block a development build recorded unrounded is its account's own: never asked for.
    chain.order = [];
    expect(
      await verifiedStartBlock(config, origin(step + 1), provider),
    ).toBeUndefined();
    expect(chain.order).toEqual([]);
    // Another deployment's block, or one at or before this deployment's.
    expect(
      await verifiedStartBlock(
        { ...config, deploymentId: "another" },
        origin(step),
        provider,
      ),
    ).toBeUndefined();
    expect(
      await verifiedStartBlock(
        {
          ...config,
          sealPool: { ...config.sealPool!, deploymentBlock: step },
        },
        origin(step),
        provider,
      ),
    ).toBeUndefined();
  });

  it("survives merges as the earliest recorded block and never moves forward", async () => {
    const account = await created();
    const block = account.vault.creationBlock!;
    // The same account restored from its words on another device: no block.
    const restored = (
      await prepareNewAccount(config, password, {
        cost,
        phrase: account.phrase,
      })
    ).vault;
    const later: AccountVault = {
      ...structuredClone(account.vault),
      creationBlock: { ...block, number: block.number + 10, hash: hashOf(1) },
    };
    for (const [a, b] of [
      [account.vault, restored],
      [restored, account.vault],
      [account.vault, later],
      [later, account.vault],
    ])
      expect(mergeAccountVault(a, b, config).creationBlock).toEqual(block);
    // Two copies of the account document, one without the block.
    expect(
      mergeAppRecords(appRecords(restored), appRecords(account.vault)),
    ).toMatchObject({ creationBlock: block });
    expect(
      mergeAppRecords(appRecords(account.vault), appRecords(restored)),
    ).toMatchObject({ creationBlock: block });
  });
});
