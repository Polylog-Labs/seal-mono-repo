/** Files named by the hosted wallet's public build record. */
export const walletBuildRecord = ".well-known/seal-build-inputs.json";

export function walletInputs(
  target: "mainnet" | "testnet",
  mainnet: "ethereum" | "base" = "ethereum",
) {
  const network = target === "mainnet" ? mainnet : "sepolia";
  return [
    "config/npm/package-lock.json",
    "config/node-version",
    "apps/web/vercel.json",
    "releases/prover/seal-wasm/manifest.json",
    ...[
      target + "-config.json",
      "relayer-pins.json",
      "deployment-receipts.json",
    ].map((file) => "config/" + network + "/" + file),
  ];
}
