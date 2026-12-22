import { KEPT_DEPTH } from "@seal-pool/sdk/stark";
import type { Provider } from "ethers";
import { accountRpc } from "./rpc";
import type { AccountVault, Config } from "./types";

/**
 * Blocks below the head a new account's creation block is taken: the depth past which the pool's
 * history treats a block as final, so a reorganisation cannot drop it.
 */
export const CREATION_BLOCK_MARGIN = KEPT_DEPTH;
/**
 * A creation block is a multiple of this (about a week on Ethereum), so the block an account asks its
 * RPC for, and the one its memo reads start at, are those of every account made in that time.
 */
export const CREATION_BLOCK_STEP = 50_000;
/** Creating an account waits at most this long for the block; past it the account has none. */
const READ_TIMEOUT_MS = 5_000;

type CreationBlock = NonNullable<AccountVault["creationBlock"]>;

function within<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The creation block of an account whose words are about to be made: `CREATION_BLOCK_MARGIN`
 * blocks below the head the RPC reports now, before the words exist, rounded down to a multiple of
 * `CREATION_BLOCK_STEP`. Nothing can name keys that don't exist yet, so no note, payment or memo of
 * the account is older than it, and its wallet starts reading there (`accountStartBlock`).
 * Undefined when the deployment has no pool or RPC, the rounded block is not after it, or the read
 * fails or is slow: the account then reads from the deployment, as a restore does.
 *
 * Read for fresh words only: words a person brings (a restore, an import) may have a history
 * older than any block this device sees.
 */
export async function readCreationBlock(
  config: Config,
  provider?: Pick<Provider, "getBlock">,
): Promise<CreationBlock | undefined> {
  if (!config.sealPool || !config.rpcUrl || !config.deploymentId)
    return undefined;
  const { deploymentBlock } = config.sealPool;
  try {
    const rpc = provider ?? accountRpc(config);
    const read = async () => {
      const head = await rpc.getBlock("latest");
      if (!head?.hash || !Number.isSafeInteger(head.number)) return undefined;
      const number =
        Math.floor(
          (head.number - CREATION_BLOCK_MARGIN) / CREATION_BLOCK_STEP,
        ) * CREATION_BLOCK_STEP;
      if (number <= deploymentBlock) return undefined;
      const block = await rpc.getBlock(number);
      if (!block?.hash || block.number !== number) return undefined;
      return {
        chainId: config.chainId,
        deploymentId: config.deploymentId,
        number,
        hash: block.hash.toLowerCase(),
      };
    };
    return await within(read(), READ_TIMEOUT_MS);
  } catch {
    return undefined;
  }
}
