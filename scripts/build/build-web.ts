/** Builds files only. Never signs transactions or publishes the website. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyMainnetDeployment } from "./mainnet-deployment.ts";
import { cleanHostedOutput } from "./clean-hosted-output.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: { target: { type: "string" }, rehearsal: { type: "string" } },
});
const target = values.target ?? process.env.SEAL_WEB_TARGET ?? "preview";
const configUrl =
  target === "mainnet"
    ? "/mainnet-config.json"
    : target === "testnet"
      ? "/testnet-config.json"
      : "/preview-config.json";
assert.ok(
  ["preview", "testnet", "mainnet"].includes(target),
  "Select preview, testnet or mainnet.",
);
if (process.env.VERCEL_ENV === "production" && target === "preview") {
  throw new Error(
    "A reviewed SealPool deployment is required for a production site.",
  );
}
assert.ok(
  !process.env.VITE_CONFIG_URL || process.env.VITE_CONFIG_URL === configUrl,
);
assert.ok(
  !process.env.SEAL_WALLET_REHEARSAL_RUN,
  "Use --rehearsal to select a local run",
);
if (values.rehearsal) {
  assert.ok(
    target === "mainnet" && !process.env.VERCEL_ENV,
    "A fork rehearsal must be an explicit local mainnet build",
  );
  process.env.SEAL_WALLET_REHEARSAL_RUN = resolve(values.rehearsal);
}
if (target === "mainnet")
  await verifyMainnetDeployment(
    process.env.SEAL_WALLET_REHEARSAL_RUN ?? resolve(root, "config/ethereum"),
    undefined,
    Boolean(values.rehearsal),
  );
process.env.VITE_CONFIG_URL = configUrl;

function buildWorkspace(workspace: string) {
  const child = spawnSync(
    "npm",
    [
      "--prefix",
      resolve(root, "config/npm"),
      "run",
      "build",
      "--workspace",
      workspace,
    ],
    { cwd: root, stdio: "inherit" },
  );
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`Build failed for ${workspace}`);
}
buildWorkspace("@seal-pool/sdk");
const output = resolve(root, "apps/web/dist");
buildWorkspace("@seal/web");
await cleanHostedOutput(output, configUrl.slice(1));
