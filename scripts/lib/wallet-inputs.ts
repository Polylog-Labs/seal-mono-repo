import assert from "node:assert/strict";

/** Files named by the hosted wallet's public build record. */
export const walletBuildRecord = ".well-known/seal-build-inputs.json";
export type WalletTarget = "mainnet" | "testnet" | "networks";

const chains = { ethereum: 1, base: 8453, sepolia: 11155111 } as const;
type Network = keyof typeof chains;
const networks = Object.keys(chains) as Network[];
const walletFile = (network: Network) =>
  "config/" +
  network +
  (network === "sepolia" ? "/testnet-config.json" : "/mainnet-config.json");

/** Reproduce the same public catalog from checkout files or verified Git blobs.
 * The two mainnets can share a pool address. Each entry keeps its chain and
 * deployment identity, including its own relayer, assets and checkpoint. */
export function walletCatalog(read: (path: string) => Buffer): Buffer {
  const deployments = networks.map((network) => {
    const config = JSON.parse(read(walletFile(network)).toString());
    assert.ok(
      config.version === 1 &&
        config.local === false &&
        !config.preview &&
        !config.fork &&
        config.chainId === chains[network] &&
        config.sealPool?.chainId === config.chainId &&
        /^0x[\da-f]{40}$/i.test(config.pool) &&
        config.sealPool.pool.toLowerCase() === config.pool.toLowerCase() &&
        config.deploymentId === network + "-" + config.pool.toLowerCase(),
      "Expected the live " + network + " wallet",
    );
    return config;
  });
  const defaultDeploymentId = deployments.find(
    (entry) => entry.chainId === chains.sepolia,
  ).deploymentId;
  return Buffer.from(
    JSON.stringify(
      {
        kind: "seal-deployments",
        version: 1,
        defaultDeploymentId,
        deployments,
      },
      null,
      2,
    ) + "\n",
  );
}

export function walletHostingConfig(
  target: WalletTarget,
  network: "ethereum" | "base" = "ethereum",
) {
  return target === "networks"
    ? "apps/web/vercel.json"
    : `apps/web/vercel.${target === "testnet" ? "sepolia" : network}.json`;
}

export function walletInputs(
  target: WalletTarget,
  mainnet: "ethereum" | "base" = "ethereum",
) {
  const selected: Network[] =
    target === "networks"
      ? networks
      : [target === "mainnet" ? mainnet : "sepolia"];
  return [
    "config/npm/package-lock.json",
    "config/node-version",
    walletHostingConfig(target, mainnet),
    "releases/prover/seal-wasm/manifest.json",
    ...selected.flatMap((network) => [
      walletFile(network),
      "config/" + network + "/relayer-pins.json",
      "config/" + network + "/deployment-receipts.json",
    ]),
  ];
}
