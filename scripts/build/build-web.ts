/** Builds files only. Never signs transactions or publishes the website. */
import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyMainnetDeployment } from "./mainnet-deployment.ts";
import { ethereumForkManifest, forkSource } from "../release/ethereum-fork.ts";
import {
  walletBuildRecord,
  walletCatalog,
  walletHostingConfig,
  walletInputs,
} from "../lib/wallet-inputs.ts";
import { cleanHostedOutput } from "./clean-hosted-output.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: {
    target: { type: "string" },
    network: { type: "string" },
    "app-distribution": { type: "boolean" },
    rehearsal: { type: "string" },
    "fork-evidence": { type: "boolean" },
    binary: { type: "string", multiple: true },
    // "app": the copy of the site the SEAL app ships inside itself (apps/native), in
    // apps/web/dist-app. It proves natively and never loads the website.
    shell: { type: "string" },
  },
});
const shell = values.shell ?? "web";
assert.ok(["web", "app"].includes(shell), "Select the web or app shell.");
const target = values.target ?? process.env.SEAL_WEB_TARGET ?? "preview";
const network = values.network ?? "ethereum";
assert.ok(
  (network === "ethereum" || network === "base") &&
    (values.network === undefined || target === "mainnet"),
  "Select ethereum or base for a mainnet wallet",
);
assert.ok(
  network === "ethereum" || !values["fork-evidence"],
  "Fork evidence is specific to Ethereum",
);
assert.ok(
  target === "preview" ||
    target === "testnet" ||
    target === "mainnet" ||
    target === "networks",
  "Select preview, testnet, mainnet or networks.",
);
const configUrl = "/" + target + "-config.json";
if (values["app-distribution"])
  assert.ok(
    shell === "app" && target !== "preview" && !values.rehearsal,
    "Distribution requires a network app build without a fork rehearsal",
  );
const releaseApp =
  shell === "app" &&
  target !== "preview" &&
  !values.rehearsal &&
  (target === "mainnet" || target === "networks" || values["app-distribution"]);
if (releaseApp) {
  const missing = walletInputs(target, network).filter(
    (file) => !existsSync(resolve(root, file)),
  );
  assert.ok(
    !missing.length,
    "Missing reviewed release inputs: " + missing.join(", "),
  );
}
if (process.env.VERCEL_ENV === "production" || releaseApp) {
  for (const key of Object.keys(process.env)) {
    // The frontend operator can opt into screening. Network and contract inputs stay pinned.
    if (!releaseApp && key === "VITE_DEPOSIT_SCREENING") continue;
    if (key.startsWith("VITE_") || key.startsWith("SEAL_")) {
      throw new Error(
        `${releaseApp ? "App" : "Hosted"} deployment inputs must come from the repository: ${key}`,
      );
    }
  }
}
assert.ok(
  !(process.env.VERCEL_ENV && shell === "app"),
  "The app's site is built locally, never by a hosted deployment.",
);
if (shell === "app") process.env.VITE_SHELL = "app";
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
assert.ok(
  !values["fork-evidence"] || values.rehearsal,
  "--fork-evidence requires --rehearsal",
);
assert.ok(
  !values.binary || values["fork-evidence"],
  "--binary requires --fork-evidence",
);
const production = process.env.VERCEL_ENV === "production";
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
if (production) git("diff", "--quiet", "HEAD", "--", ".");
if (releaseApp)
  assert.equal(
    git("status", "--porcelain"),
    "",
    "Use a clean release checkout",
  );
const source = values["fork-evidence"] ? forkSource(git) : null;
const mainnets: ("ethereum" | "base")[] =
  target === "networks"
    ? ["ethereum", "base"]
    : target === "mainnet"
      ? [network]
      : [];
const verifiedDeployments = await Promise.all(
  mainnets.map(async (name) => {
    console.log("Verifying the " + name + " wallet deployment.");
    const verified = await verifyMainnetDeployment(
      process.env.SEAL_WALLET_REHEARSAL_RUN ?? resolve(root, "config", name),
      undefined,
      Boolean(values.rehearsal),
      name,
    );
    // Leave chain observations in the build log, outside the reproducible site.
    if (verified.finalizedAt)
      console.log(
        JSON.stringify({
          network: name,
          pool: verified.pool,
          deploymentCommit: verified.commit,
          checkpoint: verified.checkpoint,
          finalized: verified.finalizedAt,
          latest: verified.verifiedAt,
        }),
      );
    return { name, verified };
  }),
);
const verified = target === "mainnet" ? verifiedDeployments[0].verified : null;
process.env.VITE_CONFIG_URL = configUrl;
process.env.SEAL_WALLET_BUILD_NETWORK = network;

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
const output = resolve(
  root,
  shell === "app" ? "apps/web/dist-app" : "apps/web/dist",
);
buildWorkspace("@seal/web");
await cleanHostedOutput(output, configUrl.slice(1));
if (verified) {
  const wallet = await readFile(resolve(output, "mainnet-config.json"));
  assert.equal(
    createHash("sha256").update(wallet).digest("hex"),
    verified.records["mainnet-config.json"],
    "Built wallet differs from verified deployment",
  );
}

// Hash the final emitted bytes for every executable or stylesheet tag in the entry page.
const indexPath = resolve(output, "index.html");
let html = await readFile(indexPath, "utf8");
for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
  if (
    tag.startsWith("<link") &&
    !/\brel="(?:modulepreload|stylesheet|preload)"/.test(tag)
  )
    continue;
  const path = /\b(?:src|href)="([^"]+)"/.exec(tag)?.[1];
  if (!path) continue;
  assert.ok(
    /^\/assets\/[\w./-]+$/.test(path) && !path.includes(".."),
    "Expected a local build asset",
  );
  const hash = createHash("sha384")
    .update(await readFile(resolve(output, "." + path)))
    .digest("base64");
  html = html.replace(
    tag,
    tag.replace(
      /\s*\/?>$/,
      ` integrity="sha384-${hash}"${tag.includes("crossorigin") ? "" : ' crossorigin="anonymous"'}>`,
    ),
  );
}
await writeFile(indexPath, html);

// Vercel loads headers from the project configuration before it runs the build.
// Compare those routes with the policy emitted by this exact wallet bundle.
if (target !== "preview" && !values.rehearsal) {
  const { document, proofWorker } = JSON.parse(
    await readFile(resolve(output, "security-headers.json"), "utf8"),
  );
  const { headers }: typeof import("../../apps/web/vercel.json") = JSON.parse(
    await readFile(resolve(root, walletHostingConfig(target, network)), "utf8"),
  );
  const policies = new Map(
    headers.map((route) => [
      route.source,
      route.headers.find((header) => header.key === "Content-Security-Policy")
        ?.value,
    ]),
  );
  assert.equal(
    policies.get("/(.*)"),
    document,
    "Vercel must serve the built wallet document policy",
  );
  for (const route of [
    "/assets/workers/(.*)",
    "/prover/(.*)",
    "/unlock-worker.js",
  ]) {
    assert.equal(
      policies.get(route),
      proofWorker,
      "Vercel must confine every wallet worker",
    );
  }
  // Publish the exact source tree and independently checkable input hashes.
  const inputs = walletInputs(target, network);
  const files = new Map(
    await Promise.all(
      inputs.map(
        async (file) => [file, await readFile(resolve(root, file))] as const,
      ),
    ),
  );
  const hashes = Object.fromEntries(
    Array.from(files, ([file, bytes]) => [
      file,
      createHash("sha256").update(bytes).digest("hex"),
    ]),
  );
  for (const { name, verified: deployment } of verifiedDeployments) {
    for (const [file, hash] of Object.entries(deployment.records))
      assert.equal(
        hashes["config/" + name + "/" + file],
        hash,
        "Deployment record changed during build: " + file,
      );
  }
  if (target === "networks") {
    const expected = walletCatalog((file) => files.get(file)!);
    assert.ok(
      expected.equals(await readFile(resolve(output, "networks-config.json"))),
      "Built network catalog differs from the reviewed deployments",
    );
    // The Sepolia release audit and older open tabs read the original bytes.
    if (shell === "web")
      await writeFile(
        resolve(output, "testnet-config.json"),
        files.get("config/sepolia/testnet-config.json")!,
      );
  }
  // Match Vite's production mode, including the local .env files for self-hosted builds.
  const { loadEnv } = await import("vite");
  const screening = loadEnv(
    "production",
    resolve(root, "apps/web"),
    "VITE_DEPOSIT_SCREENING",
  );
  const inputManifest = {
    version: 1,
    // The entry page includes the build identity and the final SRI hashes.
    ...(shell === "app"
      ? { shell, entry: createHash("sha256").update(html).digest("hex") }
      : {}),
    // Keep a clean development build distinct from an explicit distribution build.
    ...(values["app-distribution"] ? { appDistribution: true } : {}),
    target,
    configUrl,
    commit: git("rev-parse", "HEAD"),
    sourceTree: git("rev-parse", "HEAD^{tree}"),
    depositScreening:
      shell === "web" && screening.VITE_DEPOSIT_SCREENING === "true",
    sourceModified:
      git("status", "--porcelain", "--untracked-files=no").length > 0,
    node: process.version,
    npm: execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
    platform: process.platform,
    architecture: process.arch,
    files: hashes,
  };
  if (production || releaseApp)
    assert.equal(
      inputManifest.sourceModified,
      false,
      "The production build changed tracked inputs",
    );
  await writeFile(
    resolve(output, walletBuildRecord),
    JSON.stringify(inputManifest, null, 2) + "\n",
  );
}

if (source) {
  assert.ok(values.rehearsal && verified?.fork);
  const evidence = await ethereumForkManifest(
    output,
    source,
    verified,
    values.binary ?? [],
  );
  assert.deepEqual(
    forkSource(git),
    source,
    "Checkout changed during the fork build",
  );
  const path = resolve(values.rehearsal, "fork-manifest.json");
  const tmp = path + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(evidence, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  await rename(tmp, path);
  console.log("Wrote unsigned rehearsal evidence to " + path);
}
