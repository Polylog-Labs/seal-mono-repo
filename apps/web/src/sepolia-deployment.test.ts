import { expect, it, vi, afterEach } from "vitest";
import deployed from "../test-support/sepolia-config.json";
import sandbox from "../public/preview-config.json";
import {
  validateConfig,
  validateCatalog,
  selectAccountDeployment,
  hostedRpcCatalog,
} from "./config";
import { networkName } from "./network";

// Synthetic Sepolia deployment for testing wallet network selection.
const sepolia = {
  ...deployed,
  relayerUrl: "https://intent.sealpool.app",
  relayerTransport: "private-queue",
  relayerDiscoverKey: true,
};

afterEach(() => vi.unstubAllGlobals());
it("keeps deployed Sepolia and Sandbox as distinct account selections", () => {
  const live = validateConfig(sepolia);
  const demo = validateConfig(sandbox);
  expect(networkName(live)).toBe("Sepolia");
  expect(networkName(demo)).toBe("Sandbox");
  vi.stubGlobal("localStorage", { getItem: () => demo.deploymentId });
  const catalog = validateCatalog({
    version: 1,
    kind: "seal-deployments",
    defaultDeploymentId: live.deploymentId,
    deployments: [live, demo],
  });
  expect(selectAccountDeployment(catalog, "?network=sepolia").pool).toBe(
    live.pool,
  );
  expect(live.walletDeployment?.intents).toBe(deployed.sealPool.intentAdapter);
  expect(live.walletDeployment?.positions).toHaveLength(2 * live.tokens.length);
  expect(live.relayerUrl).toBe("https://intent.sealpool.app");
  expect(live.relayerTransport).toBe("private-queue");
  expect(live.relayerDiscoverKey).toBe(true);
  const proxied = hostedRpcCatalog(
    catalog,
    "/api/sepolia-rpc",
    "https://app.sealpool.app",
  );
  expect(proxied.deployments[0].rpcUrl).toBe(
    "https://app.sealpool.app/api/sepolia-rpc",
  );
  expect(proxied.deployments[0].walletRpcUrl).toBe(live.rpcUrl);
  expect(proxied.deployments[1]).toEqual(demo);
});

it("delivers payments through the relayer's memo store", () => {
  // Every payment's memo opens on its own, payments to an address included.
  expect(validateConfig(sepolia).transferDelivery).toBe("relayer");
});
