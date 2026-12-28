/** Files named by the hosted wallet's public build record. */
export const walletBuildRecord = ".well-known/seal-build-inputs.json";

export function walletHostingConfig(
  target: "mainnet" | "testnet",
  network: "ethereum" | "base" = "ethereum",
) {
  return target === "mainnet"
    ? `apps/web/vercel.${network}.json`
    : "apps/web/vercel.json";
}

export function walletInputs(
  target: "mainnet" | "testnet",
  mainnet: "ethereum" | "base" = "ethereum",
) {
  const network = target === "mainnet" ? mainnet : "sepolia";
  return [
    "config/npm/package-lock.json",
    "config/node-version",
    walletHostingConfig(target, mainnet),
    "releases/prover/seal-wasm/manifest.json",
    ...[
      target + "-config.json",
      "relayer-pins.json",
      "deployment-receipts.json",
    ].map((file) => "config/" + network + "/" + file),
  ];
}
