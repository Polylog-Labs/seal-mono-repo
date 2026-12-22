/**
 * The account registry: the entries of the account document (account-document.ts) for deployments
 * this browser hasn't opened since a restore or a file brought them. Each waits here, sealed like an
 * account file under the vault key, until its deployment opens and merges it into its vault
 * (`absorbRegistryCopy`); it is dropped after that vault's next save. An export takes what is left
 * here with the saved vaults, so a file never loses another network's records.
 */
import { readAccountStorage, writeAccountStorage } from "./account-storage";
import {
  isUnsupportedAccountFormat,
  openAccountFile,
  parseSealedAccountFile,
  sealAccountFile,
} from "./account-file";
import {
  STACK,
  encodeAccountDocument,
  mergeDocuments,
  poolKey,
  readAccountDocument,
  type AccountDocument,
  type PoolEntry,
} from "./account-document";
import { mergeAccountVault, mergeAppRecords, vaultOfEntry } from "./storage";
import { accountStorageKey } from "./device-unlock";
import { compactPoolState } from "./account-compaction";
import type { AccountVault, Config } from "./types";

export const accountBundleStorageKey = (address: string) =>
  `seal:account-bundles:v1:${address.toLowerCase()}`;

/** The deployment of a storage context: `seal:account:v1:<chain>:<deployment>:<account>`. */
export function accountContext(context: string) {
  const match = /^seal:account:v1:(\d+):(.+):(0x[\da-f]{40})$/.exec(context);
  if (
    !match ||
    !Number.isSafeInteger(Number(match[1])) ||
    Number(match[1]) <= 0
  )
    throw new Error("Invalid deployment identity in account file");
  return {
    chainId: Number(match[1]),
    deploymentId: match[2],
    address: match[3],
  };
}

/** The hash-based pool a deployment names, if it has one. */
export function deploymentPool(config: Config) {
  const seal = (config as { sealPool?: { chainId?: number; pool?: string } })
    .sealPool;
  return seal?.pool
    ? { chainId: seal.chainId ?? config.chainId, pool: seal.pool.toLowerCase() }
    : undefined;
}

/** The registry's entries. One this version can't read counts as none: it is never in the way. */
export async function registryEntries(
  address: string,
  key: CryptoKey,
): Promise<PoolEntry[]> {
  const stored = await readAccountStorage(accountBundleStorageKey(address));
  if (!stored) return [];
  try {
    if (isUnsupportedAccountFormat(JSON.parse(stored))) return [];
  } catch {
    return [];
  }
  return readAccountDocument(
    await openAccountFile(parseSealedAccountFile(stored), key),
  ).pools;
}

async function writeEntries(
  address: string,
  key: CryptoKey,
  pools: PoolEntry[],
  guard?: () => void,
) {
  const document: AccountDocument = {
    stack: STACK,
    exportedAt: Date.now(),
    pools: pools.map((entry) => ({
      ...entry,
      state: compactPoolState(entry.state),
    })),
  };
  await writeAccountStorage(
    accountBundleStorageKey(address),
    await sealAccountFile(key, encodeAccountDocument(document)),
    guard,
  );
}

/** Same-tab order of registry changes, where the browser has no Web Locks. */
const queues = new Map<string, Promise<unknown>>();
/**
 * Runs `change` (a read, then a write of the registry) under the registry's lock, which every tab
 * of this browser shares: two changes never interleave, so neither writes over the other's.
 */
function underRegistryLock<T>(address: string, change: () => Promise<T>) {
  const name = `${accountBundleStorageKey(address)}:lock`;
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks?.request) return locks.request(name, change) as Promise<T>;
  const run = (queues.get(name) ?? Promise.resolve())
    .catch(() => {})
    .then(change);
  queues.set(name, run);
  const clear = () => {
    if (queues.get(name) === run) queues.delete(name);
  };
  void run.then(clear, clear);
  return run;
}

/** Keeps `pools` for their deployments, merged with what the registry holds. */
export async function retainRegistryEntries(
  address: string,
  key: CryptoKey,
  pools: PoolEntry[],
  guard?: () => void,
) {
  if (!pools.length) return;
  await underRegistryLock(address, async () => {
    const held: AccountDocument = {
      stack: STACK,
      exportedAt: 0,
      pools: await registryEntries(address, key),
    };
    const merged = mergeDocuments(
      held,
      { stack: STACK, exportedAt: 0, pools },
      mergeAppRecords,
    );
    await writeEntries(address, key, merged.pools, guard);
  });
}

/** Drops the entries named by their `poolKey`. */
export async function dropRegistryEntries(
  address: string,
  key: CryptoKey,
  keys: string[],
  guard?: () => void,
) {
  await underRegistryLock(address, async () => {
    const pools = await registryEntries(address, key);
    const kept = pools.filter(
      (p) => !keys.includes(poolKey(p.chainId, p.pool)),
    );
    if (kept.length !== pools.length)
      await writeEntries(address, key, kept, guard);
  });
}

/**
 * Which entry is this deployment's: its storage context, else its chain and pool. With `pool`
 * given, an entry of the same context but another pool is not this deployment's: the pool was
 * deployed again since, and that entry stays with its own pool.
 */
export function entryOf(
  pools: PoolEntry[],
  context: string,
  pool?: { chainId: number | string; pool: string },
) {
  const same = (p: PoolEntry) =>
    !pool || poolKey(p.chainId, p.pool) === poolKey(pool.chainId, pool.pool);
  return (
    pools.find((p) => p.deployment === context && same(p)) ??
    (pool && pools.find(same))
  );
}

/**
 * Merges this deployment's registry entry, if any, into `vault`. `entry` names it for dropping once
 * the vault is saved.
 */
export async function absorbRegistryCopy(
  config: Config,
  address: string,
  key: CryptoKey,
  vault: AccountVault,
): Promise<{ vault: AccountVault; entry?: string }> {
  const context = accountStorageKey(config, address);
  const pool = vault.sealWallet ?? deploymentPool(config);
  const found = entryOf(await registryEntries(address, key), context, pool);
  if (!found) return { vault };
  return {
    vault: mergeAccountVault(vault, vaultOfEntry(vault, found), config),
    entry: poolKey(found.chainId, found.pool),
  };
}
