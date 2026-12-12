// Exercise a built wallet and initialized relayer against the same loopback Ethereum deployment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getAddress } from "ethers";
import { connect, isLoopback } from "../../lib/deploy-chain.ts";
import {
  ethereumForkManifest,
  forkSource,
  verifyServedFork,
} from "../../release/ethereum-fork.ts";
import { repositoryRoot } from "../../lib/intent-service-binary.ts";
import { verifyMainnetDeployment } from "../../build/mainnet-deployment.ts";

const { values } = parseArgs({
  options: {
    run: { type: "string" },
    wallet: { type: "string" },
    evidence: { type: "string" },
    executor: { type: "string" },
    "offline-exit": { type: "boolean" },
    "fork-evidence": { type: "boolean" },
    binary: { type: "string", multiple: true },
  },
});
assert.ok(
  values.run &&
    values.wallet &&
    values.evidence &&
    (values.executor || values["offline-exit"]),
  "Supply --run <deployment directory> --wallet <loopback wallet origin> (--executor <initialized address> or --offline-exit) --evidence <output file>",
);
assert.ok(
  !values.binary || values["fork-evidence"],
  "--binary requires --fork-evidence",
);
const run = resolve(values.run);
const config = JSON.parse(
  await readFile(join(run, "mainnet-config.json"), "utf8"),
);
for (const endpoint of [values.wallet, config.rpcUrl, config.relayerUrl]) {
  const url = new URL(endpoint);
  assert.ok(
    isLoopback(endpoint) &&
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password,
    "Rehearsal services must use loopback HTTP",
  );
}
const deployment = await verifyMainnetDeployment(run, undefined, true);
const response = await fetch(new URL("/mainnet-config.json", values.wallet), {
  redirect: "error",
});
assert.ok(response.ok, "The hosted build must serve its mainnet catalog");
assert.deepEqual(
  await response.json(),
  config,
  "The built wallet must serve the selected run",
);
const entry = await fetch(new URL("/", values.wallet), { redirect: "error" });
assert.ok(entry.ok, "Wallet entry page unavailable");
const headers = await fetch(new URL("/security-headers.json", values.wallet), {
  redirect: "error",
});
assert.ok(headers.ok, "Missing security policies for the wallet build");
const policies = await headers.json();
assert.ok(
  policies.document && policies.proofWorker,
  "Incomplete wallet security policies",
);
assert.equal(
  entry.headers.get("content-security-policy"),
  policies.document,
  "Served wallet CSP differs from its build",
);
const worker = await fetch(new URL("/unlock-worker.js", values.wallet), {
  method: "HEAD",
  redirect: "error",
});
assert.ok(worker.ok, "Wallet unlock worker unavailable");
assert.equal(
  worker.headers.get("content-security-policy"),
  policies.proofWorker,
  "Served worker CSP differs from its build",
);

const entrySha256 = createHash("sha256")
  .update(Buffer.from(await entry.arrayBuffer()))
  .digest("hex");
const binding = async () => {
  if (!values["fork-evidence"]) return;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repositoryRoot, encoding: "utf8" }).trim();
  const source = forkSource(git);
  const current = await ethereumForkManifest(
    join(repositoryRoot, "apps/web/dist"),
    source,
    deployment,
    values.binary ?? [],
  );
  const rpc = connect(config.rpcUrl, 1);
  try {
    const result = await verifyServedFork(
      await readFile(join(run, "fork-manifest.json"), "utf8"),
      current,
      values.wallet!,
      entrySha256,
      (height) => rpc.getBlock(height),
    );
    assert.deepEqual(
      forkSource(git),
      source,
      "Checkout changed during verification",
    );
    return result;
  } finally {
    rpc.destroy();
  }
};
const verified = await binding();
const receipts = JSON.parse(
  await readFile(join(run, "deployment-receipts.json"), "utf8"),
);
const directory = await mkdtemp(join(tmpdir(), "seal-ethereum-bootstrap-"));
const path = join(directory, "integration.json");
await writeFile(
  path,
  JSON.stringify({
    directory,
    release: {
      sourceCommit: receipts.release.commit,
      planSha256: receipts.release.planSha256,
      deploymentTransactions: receipts.transactions.length,
    },
    entrySha256,
    expectedExecutor: values.executor && getAddress(values.executor),
    url: new URL(values.wallet).origin,
    config,
    rpcUrl: config.rpcUrl,
    relayerUrl: config.relayerUrl,
  }),
);
const result = spawnSync(
  join(repositoryRoot, "node_modules/.bin/playwright"),
  [
    "test",
    "--config",
    "apps/web/playwright.integration.config.ts",
    values["offline-exit"]
      ? "ethereum-offline-exit.spec.ts"
      : "ethereum-bootstrap.spec.ts",
  ],
  {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      SEAL_APP_INTEGRATION: path,
      SEAL_ETHEREUM_BOOTSTRAP: values["offline-exit"] ? "offline-exit" : "1",
    },
    stdio: "inherit",
  },
);
if (result.error) throw result.error;
assert.equal(
  result.status,
  0,
  "Wallet rehearsal failed; artifacts are in " + directory,
);
const report = await readFile(join(directory, "receipts.json"), "utf8");
await writeFile(
  values.evidence,
  verified
    ? JSON.stringify({ ...JSON.parse(report), ...verified }, null, 2) + "\n"
    : report,
);
await rm(directory, { recursive: true, force: true });
