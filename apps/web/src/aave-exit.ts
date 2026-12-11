import { en } from "../../shared/i18n/core";
import {
  AAVE_INACTIVE_TEXT,
  AAVE_PAUSED_TEXT,
  positionExitState,
} from "@seal-pool/sdk";
import { formatUnits } from "ethers";
import type { Provider } from "ethers";
import type { Config } from "./types";
import { accountRpc } from "./rpc";

/**
 * Why Aave won't pay `assets` out of an Aave position right now, or undefined when it will (or
 * when this app can't tell: the chain then decides). Read from Aave itself through this app's
 * normal RPC: a public read about the reserve, nothing about the user. A vault reads balances only,
 * so without this a paused reserve shows up as a failed simulation.
 *
 * `arriving`: the assets are moved into the position first, so what it holds now is no limit.
 * Aave's own cash still is: what is moved in could be borrowed before it is paid out.
 */
export async function aaveExitProblem(
  config: Config,
  position: { id: string; mode: string; symbol: string; decimals: number },
  assets: bigint,
  provider: Pick<Provider, "getBlockNumber" | "getBalance" | "call"> = accountRpc(config),
  arriving = false,
): Promise<string | undefined> {
  if (position.mode !== "aave") return undefined;
  try {
    const block = await provider.getBlockNumber();
    const state = await positionExitState({
      pool: config.pool,
      position: position.id,
      weth: config.sealPool?.weth,
      read: (request) => provider.call({ ...request, blockTag: block }),
      balance: (address) => provider.getBalance(address, block),
    });
    if (state.blocked === "paused") return AAVE_PAUSED_TEXT;
    if (state.blocked === "inactive") return AAVE_INACTIVE_TEXT;
    const limit = arriving ? state.available : state.withdrawable;
    if (limit !== undefined && assets > limit)
      return en`Aave can pay out only ${formatUnits(limit, position.decimals)} ${position.symbol} from this position right now. Withdraw less, or try again later.`;
  } catch {
    /* Unknown: let the chain decide. */
  }
  return undefined;
}
