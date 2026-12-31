import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  checksums,
  cidBytes,
  contenthashCid,
  ipfsContenthash,
  isDeploymentConfig,
  mirrorDeployments,
  readRewrites,
  redirectsFile,
  siteFiles,
  siteManifest,
  workerPaths,
} from "../../lib/mirror.ts";
import { FRONTEND_SECURITY_HEADERS } from "../../lib/frontend-policy.ts";

const vercel = JSON.parse(
  await readFile(
    new URL("../../../apps/web/vercel.json", import.meta.url),
    "utf8",
  ),
);

test("mirrors serve the same pages and worker scripts as the hosted app", () => {
  const rewrites = readRewrites(vercel);
  assert.deepEqual(
    rewrites.map((r) => r.source),
    [
      "/testnet",
      "/testnet/",
      "/sandbox",
      "/sandbox/",
      "/app",
      "/app/",
      "/verify",
      "/verify/",
      "/relayer",
      "/relayer/",
      "/maker",
      "/maker/",
      "/stats",
      "/stats/",
    ],
  );
  assert.ok(rewrites.every((r) => r.destination === "/index.html"));
  assert.deepEqual(
    workerPaths(vercel, [
      "index.html",
      "assets/workers/session-abc123.js",
      "assets/workers-old/ordinary.js",
      "prover/stark-prover.js",
      "prover/pkg/seal_wasm.js",
      "prover/pkg/seal_wasm_bg.wasm",
    ]),
    [
      "/prover/pkg/seal_wasm.js",
      "/prover/pkg/seal_wasm_bg.wasm",
      "/prover/stark-prover.js",
      "/unlock-worker.js",
      "/assets/workers/session-abc123.js",
    ],
  );
  assert.throws(() =>
    workerPaths(
      {
        headers: [
          {
            source: "/prover/(.*)",
            headers: [{ key: "Content-Security-Policy", value: "x" }],
          },
        ],
      },
      ["prover/a b.js"],
    ),
  );
  assert.equal(
    redirectsFile(rewrites),
    "/testnet /index.html 200\n/testnet/ /index.html 200\n/sandbox /index.html 200\n/sandbox/ /index.html 200\n/app /index.html 200\n/app/ /index.html 200\n/verify /index.html 200\n/verify/ /index.html 200\n/relayer /index.html 200\n/relayer/ /index.html 200\n/maker /index.html 200\n/maker/ /index.html 200\n/stats /index.html 200\n/stats/ /index.html 200\n",
  );
});

test("the site manifest carries the hosted headers and both policies", () => {
  const manifest = siteManifest(
    { document: "default-src 'none'", proofWorker: "connect-src 'self'" },
    readRewrites(vercel),
    workerPaths(vercel),
  );
  assert.equal(manifest.format, "seal-mirror-site");
  assert.deepEqual(manifest.headers, FRONTEND_SECURITY_HEADERS);
  assert.ok(!("Content-Security-Policy" in manifest.headers));
  assert.equal(manifest.documentPolicy, "default-src 'none'");
  assert.equal(manifest.workerPolicy, "connect-src 'self'");
});

test("mirrors refuse rewrites they cannot reproduce", () => {
  for (const source of ["/app/(.*)", "/../x", "/a?b"])
    assert.throws(() =>
      readRewrites({ rewrites: [{ source, destination: "/index.html" }] }),
    );
  assert.throws(() =>
    readRewrites({ rewrites: [{ source: "/app", destination: "/../x" }] }),
  );
});

test("checksums do not depend on file order", () => {
  const a = { path: "b.js", bytes: new Uint8Array([1]) };
  const b = { path: "a.js", bytes: new Uint8Array([2]) };
  const first = checksums([a, b]);
  assert.deepEqual(first, checksums([b, a]));
  assert.match(first.text, /^[0-9a-f]{64} {2}a\.js\n[0-9a-f]{64} {2}b\.js\n$/);
  assert.notEqual(
    first.digest,
    checksums([a, { ...b, bytes: new Uint8Array([3]) }]).digest,
  );
});

test("mirrored deployments discover the key of the relayer they use", () => {
  const live = {
    version: 1,
    chainId: 1,
    pool: "0x" + "11".repeat(20),
    local: false,
    relayerUrl: "https://intent.sealpool.app",
    relayerTransport: "private-queue",
    relayerSubmissionKey: "0x" + "ab".repeat(1216),
  };
  const sandbox = { ...live, preview: true };
  const direct = {
    ...live,
    relayerTransport: undefined,
    relayerUrl: undefined,
  };
  assert.ok(isDeploymentConfig(live));
  assert.ok(isDeploymentConfig({ kind: "seal-deployments", deployments: [] }));
  assert.ok(!isDeploymentConfig({ document: "default-src 'none'" }));
  assert.ok(!isDeploymentConfig(["not", "a", "config"]));
  const mirrored = mirrorDeployments(live);
  assert.equal(mirrored.relayerDiscoverKey, true);
  assert.ok(!("relayerSubmissionKey" in mirrored));
  // The packaged relayer stays for hosts that serve no API, such as IPFS gateways.
  assert.equal(mirrored.relayerUrl, live.relayerUrl);
  const catalog = mirrorDeployments({
    kind: "seal-deployments",
    version: 1,
    defaultDeploymentId: "live",
    deployments: [live, sandbox, direct],
  });
  assert.equal(catalog.deployments[0].relayerDiscoverKey, true);
  assert.deepEqual(catalog.deployments[1], sandbox);
  assert.deepEqual(catalog.deployments[2], direct);
});

test("ENS contenthash names the release CID as EIP-1577 encodes it", () => {
  // The example in the ENS documentation: ipfs://QmRAQB6YaCyidP37UdDnjFY5vQuiBrcqdyoW1CuDgwxkD4.
  const cid = "bafybeibj6lixxzqtsb45ysdjnupvqkufgdvzqbnvmhw2kf7cfkesy7r7d4";
  const contenthash =
    "0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";
  assert.equal(ipfsContenthash(cid), contenthash);
  assert.equal(contenthashCid(contenthash), cid);
  assert.equal(contenthashCid("0x"), undefined);
  assert.equal(contenthashCid("0xe40101701220" + "00".repeat(32)), undefined);
  for (const bad of [
    "QmRAQB6YaCyidP37UdDnjFY5vQuiBrcqdyoW1CuDgwxkD4",
    cid.toUpperCase(),
    cid.slice(0, -4),
    "b" + "a".repeat(58),
  ])
    assert.throws(() => cidBytes(bad), bad);
});

test("the published site release record names a CID only once one is published", async () => {
  const record = JSON.parse(
    await readFile(
      new URL("../../../releases/site/release.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(record.format, "seal-site-release");
  assert.equal(record.version, 1);
  if (record.cid !== null) {
    cidBytes(record.cid);
    assert.match(record.commit, /^[0-9a-f]{40}$/);
    assert.match(record.sha256sums, /^[0-9a-f]{64}$/);
  }
  if (record.onion !== null)
    assert.match(record.onion, /^http:\/\/[a-z2-7]{56}\.onion$/);
  if (record.ens !== null) assert.match(record.ens, /^([a-z0-9-]+\.)+eth$/);
});

test("the packaged and signed file set includes only public metadata and regular files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "seal-mirror-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".well-known"));
  await mkdir(join(dir, ".vite"));
  await mkdir(join(dir, "assets"));
  const expected = [
    ".vite/manifest.json",
    ".well-known/seal-build-inputs.json",
    ".well-known/security.txt",
    "index.html",
  ];
  for (const file of expected) await writeFile(join(dir, file), "public");
  assert.deepEqual(await siteFiles(dir), expected);
  await mkdir(join(dir, "sub/".repeat(33)), { recursive: true });
  await assert.rejects(siteFiles(dir), /too deep/);
  await rm(join(dir, "sub"), { recursive: true });
  for (const file of [
    ".env",
    ".well-known/token",
    "assets/.env",
    ".vite/credentials",
  ]) {
    await writeFile(join(dir, file), "private");
    await assert.rejects(siteFiles(dir), /Unexpected hidden site entry/);
    await rm(join(dir, file));
  }
  if (process.platform !== "win32") {
    await symlink("index.html", join(dir, "alias"));
    await assert.rejects(siteFiles(dir), /Unexpected site entry/);
  }
});

test("the relayer checks its cached site and deployment before reusing a build", async (t) => {
  if (process.platform === "win32")
    return t.skip("The relayer uses POSIX tools");
  const root = await mkdtemp(join(tmpdir(), "seal site "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const deployment = join(root, "config/sepolia");
  await mkdir(deployment, { recursive: true });
  await writeFile(join(deployment, "testnet-config.json"), "{}");
  const pins = join(deployment, "relayer-pins.json");
  await writeFile(pins, "{}");
  git("init", "-q");
  git("add", "config");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "Deployment fixture",
  );
  const cache = join(root, "cache");
  const commit = git("rev-parse", "HEAD");
  const directory = join(cache, "testnet-" + commit);
  const site = join(directory, "site");
  await mkdir(join(site, ".well-known"), { recursive: true });
  const file = join(site, "index.html");
  await writeFile(file, "wallet");
  await writeFile(join(site, "mirror.json"), "{}");
  await writeFile(join(directory, "mirror.json"), "{}");
  const inputs = {
    target: "testnet",
    commit,
    sourceModified: false,
    files: {},
  };
  const writePackage = async (record: typeof inputs) => {
    const path = ".well-known/seal-build-inputs.json";
    const bytes = Buffer.from(JSON.stringify(record, null, 2) + "\n");
    await writeFile(join(site, path), bytes);
    const files = [
      { path, bytes },
      { path: "index.html", bytes: Buffer.from("wallet") },
      { path: "mirror.json", bytes: Buffer.from("{}") },
    ];
    await writeFile(join(directory, "SHA256SUMS"), checksums(files).text);
  };
  const script = fileURLToPath(
    new URL("../../mirror/prepare.sh", import.meta.url),
  );
  const prepare = () =>
    execFileSync("sh", [script, "testnet", deployment, cache], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    }).trim();
  for (const wrong of [
    { target: "mainnet" },
    { commit: "0".repeat(40) },
    { sourceModified: true },
  ]) {
    await writePackage({ ...inputs, ...wrong });
    assert.throws(prepare, /cache failed verification/);
  }
  await writePackage(inputs);
  assert.equal(prepare(), directory);
  await writeFile(pins, '{"pool":"different"}');
  assert.throws(prepare, /differs from the committed/);
  await writeFile(pins, "{}");
  const extra = join(site, "untracked.txt");
  await writeFile(extra, "private");
  assert.throws(prepare, /cache failed verification/);
  await rm(extra);
  await writeFile(file, "different");
  assert.throws(prepare, /cache failed verification/);
  await rm(file);
  assert.throws(prepare, /cache failed verification/);
  await symlink("mirror.json", file);
  assert.throws(prepare, /cache failed verification/);
});

test(
  "the operator check compares both mirrors, including the threaded prover and extra assets",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "seal-mirror-check-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const server = createServer();
    await new Promise<void>((done, reject) =>
      server.once("error", reject).listen(join(root, "socks"), done),
    );
    t.after(() => server.close());
    const site = join(root, "site");
    const threaded = "prover/abcdef/pkg-threads/seal_wasm_bg.wasm";
    for (const name of [
      "index.html",
      "mirror.json",
      "assets/client.js",
      ".well-known/seal-build-inputs.json",
      "prover/abcdef/pkg/seal_wasm_bg.wasm",
      threaded,
    ]) {
      await mkdir(join(site, name, ".."), { recursive: true });
      await writeFile(join(site, name), name);
    }
    const cid = "b" + "a".repeat(58);
    const onion = "b".repeat(56) + ".onion";
    await writeFile(join(root, "ipfs"), '#!/bin/bash\necho "$CID"\n', {
      mode: 0o700,
    });
    // Serve the fixture through both curl paths without opening a network connection.
    await writeFile(
      join(root, "curl"),
      `#!/bin/bash
set -eu
while [[ $# -gt 0 ]]; do
    case $1 in
        --output) out=$2; shift ;;
        --dump-header) headers=$2; shift ;;
        http://*) url=$1 ;;
    esac
    shift
done
case $url in
    http://127.0.0.1:8791/*) mirror=IPFS; file=\${url#http://127.0.0.1:8791/} ;;
    http://"$ONION"/*) mirror=Tor; file=\${url#http://"$ONION"/} ;;
    *) exit 2 ;;
esac
case $file in ''|app|verify) file=index.html;; esac
echo "Content-Security-Policy: default-src 'self'" > "$headers"
if [[ $file = *.wasm && $BAD_TYPE != "$mirror/$file" ]]; then
    echo 'Content-Type: application/wasm' >> "$headers"
fi
cp "$SITE/$file" "$out"
if [[ $CORRUPT = "$mirror/$file" ]]; then echo changed >> "$out"; fi
echo 200
`,
      { mode: 0o700 },
    );
    const script = fileURLToPath(
      new URL("../../mirror/check.sh", import.meta.url),
    );
    function check(all: boolean, corrupt = "", badType = "") {
      return execFileSync(
        "bash",
        [script, ...(all ? ["--all"] : []), site, cid, onion, root],
        {
          encoding: "utf8",
          stdio: "pipe",
          env: {
            PATH: root + ":/usr/bin:/bin",
            SITE: site,
            CID: cid,
            ONION: onion,
            CORRUPT: corrupt,
            BAD_TYPE: badType,
          },
        },
      );
    }
    assert.match(check(false), /pkg-threads/);
    assert.match(check(true), /assets\/client\.js/);
    for (const mirror of ["Tor", "IPFS"]) {
      assert.throws(() => check(false, mirror + "/" + threaded), /mismatch/);
      assert.throws(
        () => check(true, mirror + "/assets/client.js"),
        /mismatch/,
      );
      assert.throws(
        () => check(true, "", mirror + "/" + threaded),
        /WASM content type/,
      );
    }
    await symlink("index.html", join(site, "link"));
    assert.throws(() => check(true), /Unexpected path/);
    await rm(join(site, threaded));
    assert.throws(() => check(false), /Incomplete reference/);
  },
);
