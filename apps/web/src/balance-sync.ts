import { isRpcReadHeadLag } from "@seal-pool/sdk/rpc-retry";
import { en } from "../../shared/i18n/core";
import { interruptedBalanceRead } from "./errors";

/** One short retry for a dropped connection, within a single sync. A slow failover
 * already used the budget. Never wrap proofs, signing or submissions in this helper. */
export async function syncBalances(
  read: () => Promise<void>,
  current: () => boolean,
  catchingUp: () => void,
) {
  const start = performance.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (failure) {
      const lag =
        isRpcReadHeadLag("eth_getLogs", failure) ||
        (failure instanceof Error &&
          /block range extends beyond current head block/i.test(
            failure.message,
          ));
      if (!current()) throw failure;
      if (lag) {
        if (attempt >= 2)
          throw new Error(
            en(
              "The Sepolia RPC is catching up. Try opening or refreshing the account again.",
            ),
          );
        catchingUp();
      } else if (
        attempt ||
        performance.now() - start >= 7000 ||
        !interruptedBalanceRead(failure)
      ) {
        throw failure;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, lag ? 500 * (attempt + 1) : 350),
      );
      if (!current()) throw failure;
    }
  }
}
