/** Builds files only. Never signs transactions or publishes the website. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { cleanHostedOutput } from "./clean-hosted-output.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: { target: { type: "string" } },
});
const target = values.target ?? process.env.SEAL_WEB_TARGET ?? "preview";
const configUrl =
  target === "testnet" ? "/testnet-config.json" : "/preview-config.json";
assert.ok(
  ["preview", "testnet"].includes(target),
  "Select preview or testnet.",
);
if (process.env.VERCEL_ENV === "production") {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("VITE_") || key === "SEAL_TESTNET_RUN") {
      throw new Error(
        `Hosted deployment inputs must come from the repository: ${key}`,
      );
    }
  }
}
if (process.env.VERCEL_ENV === "production" && target !== "testnet") {
  throw new Error(
    "A reviewed SealPool deployment is required for a production site.",
  );
}
assert.ok(
  !process.env.VITE_CONFIG_URL || process.env.VITE_CONFIG_URL === configUrl,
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
if (target === "testnet") {
  const { document, proofWorker } = JSON.parse(
    await readFile(resolve(output, "security-headers.json"), "utf8"),
  );
  const { headers } = JSON.parse(
    await readFile(resolve(root, "apps/web/vercel.json"), "utf8"),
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
}
