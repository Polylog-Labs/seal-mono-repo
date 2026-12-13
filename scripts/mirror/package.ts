/**
 * Package the built web app as a mirror that runs without Vercel (`make site` runs this).
 *
 *   just build-web
 *   just mirror-package [--out DIR]
 *
 * Output (default `.local/site`):
 *   site/          the web build, plus `_redirects` for IPFS gateways and its own `mirror.json`,
 *                  so a release fetched by its CID is complete
 *   mirror.json    the headers and rewrites `seal-intent-service` serves the site with
 *   SHA256SUMS     one hash per site file; release.json records its digest and the commit
 *
 * `make run` serves the published release (`releases/site/release.json`) when there is one, and
 * this build otherwise. With `ipfs` installed, this prints the build's CID and whether it matches
 * the published one: anyone can rebuild a release and check it.
 */
import { execFileSync } from "node:child_process";
import { cp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  checksums,
  isDeploymentConfig,
  mirrorDeployments,
  readRewrites,
  redirectsFile,
  siteCid,
  siteFiles,
  siteManifest,
  workerPaths,
  type BuildPolicy,
} from "../lib/mirror.ts";

const repository = resolve(import.meta.dirname, "../..");
const { values } = parseArgs({
  options: {
    dist: { type: "string" },
    out: { type: "string" },
    "defer-cid": { type: "boolean" },
  },
});
const dist = resolve(repository, values.dist ?? "apps/web/dist");
const out = resolve(repository, values.out ?? ".local/site");
const site = join(out, "site");

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repository }).toString().trim();

let policy: BuildPolicy;
try {
  policy = JSON.parse(
    await readFile(join(dist, "security-headers.json"), "utf8"),
  );
} catch {
  throw new Error(`No web build in ${dist}. Run \`just build-web\` first.`);
}
const vercel = JSON.parse(
  await readFile(join(repository, "apps/web/vercel.json"), "utf8"),
);
const rewrites = readRewrites(vercel);

const inputs = ".well-known/seal-build-inputs.json";
const commit = git("rev-parse", "HEAD");
const build = (await siteFiles(dist)).includes(inputs)
  ? JSON.parse(await readFile(join(dist, inputs), "utf8"))
  : null;
if (build && build.commit !== commit)
  throw new Error(
    "Web build belongs to another commit. Run `make site` again.",
  );
await rm(out, { recursive: true, force: true });
await cp(dist, site, { recursive: true });
await writeFile(join(site, "_redirects"), redirectsFile(rewrites));
// On a relayer's onion address the app relays through that same origin.
for (const entry of await readdir(site, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
  const path = join(site, entry.name);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch {
    continue;
  }
  if (!isDeploymentConfig(value)) continue;
  await writeFile(
    path,
    JSON.stringify(mirrorDeployments(value), null, 2) + "\n",
  );
  console.log(
    `Mirror relayer: ${entry.name} uses its onion origin as relayer.`,
  );
}
const manifest =
  JSON.stringify(
    siteManifest(policy, rewrites, workerPaths(vercel, await siteFiles(site))),
    null,
    2,
  ) + "\n";
await writeFile(join(out, "mirror.json"), manifest);
// Inside the site too, so the CID covers it and a relayer can serve a release it fetched.
await writeFile(join(site, "mirror.json"), manifest);

const files = await Promise.all(
  (await siteFiles(site)).map(async (path) => ({
    path,
    bytes: await readFile(join(site, path)),
  })),
);
const sums = checksums(files);
await writeFile(join(out, "SHA256SUMS"), sums.text);
// The settings `seal-intent-service` pins with, without pinning. Needs Kubo; optional.
// On a fresh relayer the private Kubo repository is initialized only at service startup.
const cid = values["defer-cid"] ? null : siteCid(site);
const release = {
  format: "seal-site",
  version: 1,
  commit,
  cid,
  // A build from uncommitted sources cannot be checked against the commit.
  uncommittedSources:
    build?.sourceModified === true ||
    git(
      "status",
      "--porcelain",
      "--",
      "apps",
      "seal-pool/packages/sdk",
      "scripts",
      "config",
      "releases",
    ).length > 0,
  files: files.length,
  bytes: files.reduce((total, f) => total + f.bytes.length, 0),
  sha256sums: sums.digest,
};
await writeFile(
  join(out, "release.json"),
  JSON.stringify(release, null, 2) + "\n",
);
console.log(
  `Packaged ${release.files} files (${(release.bytes / 1e6).toFixed(1)} MB) in ${relative(repository, out)}`,
);
console.log(`SHA256SUMS digest: ${sums.digest}`);
const published = JSON.parse(
  await readFile(join(repository, "releases/site/release.json"), "utf8"),
);
if (values["defer-cid"])
  console.log("The relayer will calculate the CID when it pins the site.");
else if (!cid)
  console.log(
    `Install Kubo and run \`ipfs add -r -Q --hidden --only-hash --cid-version=1 ${site}\` for its CID.`,
  );
else if (!published.cid)
  console.log(`CID: ${cid} (no release is published yet)`);
else if (published.cid === cid)
  console.log(`CID: ${cid}, the published release (${published.commit}).`);
else
  console.log(
    `CID: ${cid}. The published release is ${published.cid}, built from ${published.commit}; check out that commit to compare.`,
  );
console.log(
  `make run serves ${published.cid ? "the published release, or this build when it cannot be fetched" : "this build"}.`,
);
if (release.uncommittedSources)
  console.log(
    "Warning: built from uncommitted sources; this copy cannot be checked against the commit.",
  );
