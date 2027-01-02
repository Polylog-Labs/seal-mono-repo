import { createContext, useContext } from "react";
import type { DeploymentCatalog } from "./types";

export class NetworkSwitchBusy extends Error {}

export const DeploymentContext = createContext<{
  catalog: DeploymentCatalog;
  select: (deploymentId: string, page?: "pool-activity") => Promise<void>;
  beforeSandbox: (disconnect: () => Promise<void>) => () => void;
  guardSwitch: (canLeave: () => boolean) => () => void;
} | null>(null);
export const useDeployments = () => useContext(DeploymentContext);
