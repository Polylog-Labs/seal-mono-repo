import { createContext, useContext } from "react";
import type { DeploymentCatalog } from "./types";

export const DeploymentContext = createContext<{
  catalog: DeploymentCatalog;
  select: (deploymentId: string) => Promise<void>;
  beforeSandbox: (disconnect: () => Promise<void>) => () => void;
  guardSwitch: (canLeave: () => boolean) => () => void;
} | null>(null);
export const useDeployments = () => useContext(DeploymentContext);
