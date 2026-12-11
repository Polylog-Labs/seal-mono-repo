import { createContext } from "react";
import type { Config } from "./types";

/**
 * The deployment whose mainnet RPC the gas level is read from (`gas-level.ts`, through
 * `gasStationRpcs`). Its own module, so the app's first screen does not load the Gas page's code.
 */
export const GasLevelConfig = createContext<
  Pick<Config, "chainId" | "local" | "rpcUrl"> | undefined
>(undefined);
