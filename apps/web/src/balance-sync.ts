import { isRpcReadHeadLag } from "@seal-pool/sdk/rpc-retry";
import {
  chainReadFailed,
  historyPruned,
  OfflineError,
  RpcsUnavailableError,
} from "./errors";

const HEAD_LAG_WAITS = [500, 1000];
const SECOND_ROUND_MS = 350;

/**
 * A read that tries every configured RPC in turn (GuardedRpcProvider), twice at most. When the
 * whole list fails, the internet is checked first: without it nothing else is asked and the
 * person reads that they are offline. With it, the list is tried once more before the RPCs are
 * called unavailable. The caller keeps syncing in the background either way. Never wrap proofs,
 * signing or submissions in this helper.
 */
export async function syncBalances(
  read: () => Promise<void>,
  {
    current,
    catchingUp,
    internet,
    fallbacks,
  }: {
    current: () => boolean;
    catchingUp: () => void;
    /** Whether this device reaches the internet at all. */
    internet: () => Promise<boolean>;
    /** Other RPCs stand behind the first. Without them, a pruned history has its own remedy. */
    fallbacks: boolean;
  },
) {
  let waits = 0;
  let secondRound = false;
  for (;;) {
    try {
      return await read();
    } catch (failure) {
      if (!current()) throw failure;
      const lag =
        isRpcReadHeadLag("eth_getLogs", failure) ||
        (failure instanceof Error &&
          /block range extends beyond current head block/i.test(
            failure.message,
          ));
      if (lag && waits < HEAD_LAG_WAITS.length) {
        catchingUp();
        await pause(HEAD_LAG_WAITS[waits++]);
      } else if (lag) {
        throw new RpcsUnavailableError(failure);
      } else {
        if (!chainReadFailed(failure)) throw failure;
        if (!(await internet())) throw new OfflineError(failure);
        if (secondRound)
          throw !fallbacks && historyPruned(failure)
            ? failure
            : new RpcsUnavailableError(failure);
        secondRound = true;
        await pause(SECOND_ROUND_MS);
      }
      if (!current()) throw failure;
    }
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
