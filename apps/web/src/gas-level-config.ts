import { createContext } from "react";
import type { Config } from "./types";

/**
 * The deployment whose relayer the gas level is read from (`gas-level.ts`, `GET /relay/batch`).
 * Its own module, so the app's first screen does not load the relayer client.
 */
export const GasLevelConfig = createContext<
  Pick<Config, "chainId" | "relayerUrl" | "sealPool" | "preview"> | undefined
>(undefined);
