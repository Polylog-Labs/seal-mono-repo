import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Wallet } from "ethers";
import { starkProverVersion } from "../../build/stark-prover-version.ts";
import { singleEthereumDeployment } from "../../release/ethereum-wallet.ts";
import { checksums } from "../../lib/mirror.ts";
import {
  catalogDeployments,
  checkPolicy,
  checkSignatures,
  createManifest,
  envelope,
  main,
  manifestDigest,
  parseBinary,
  signEd25519,
  signingMessage,
  verifyRelease,
  type SignerPolicy,
} from "../../release/manifest.ts";

test("shared policy cases check distinct signing keys", async () => {
  const { policyCases } = JSON.parse(
    await readFile(
      new URL(
        "../../../intent-service-rs/tests/release-vectors.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  for (const { name, accepted, signers, threshold } of policyCases) {
    const check = () => checkPolicy({ signers, threshold });
    if (accepted) assert.doesNotThrow(check, name);
    else assert.throws(check, /Duplicate signing key/, name);
  }
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const releaseCatalog = new URL(
  "../../../config/sepolia/testnet-config.json",
  import.meta.url,
);
const runtime = new URL("../../../releases/prover/seal-wasm/", import.meta.url);
const prefix = "prover/" + starkProverVersion() + "/";
const TOOLCHAIN = { node: "22.23.5", rust: "1.94.1", nodeUsed: "22.23.5" };
const noCid = () => null;

async function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "seal-release-"));
  const site = join(root, "dist");
  await write(site, {
    "index.html": "<!doctype html><html></html>",
    "assets/app.js": "console.log(1)",
    "production-config.json": await readFile(releaseCatalog, "utf8"),
    [prefix + "stark-prover.js"]: "// browser worker fixture",
  });
  await cp(runtime, join(site, prefix), { recursive: true });
  await write(root, { "bin/seal": "binary bytes" });
  return { root, site, binary: join(root, "bin/seal") };
}

test("a manifest names every site file, the catalog, its proof manifests and the binaries", async () => {
  const { root, site, binary } = await fixture();
  try {
    const { manifest, warnings } = await createManifest({
      site,
      cid: "bafytest",
      computeCid: () => "bafytest",
      binaries: [parseBinary(`seal:x86_64-unknown-linux-gnu=${binary}`)],
      commit: "a".repeat(40),
      uncommittedSources: false,
      toolchain: TOOLCHAIN,
    });
    assert.deepEqual(warnings, []);
    assert.equal(manifest.site.count, 10);
    assert.equal(
      manifest.site.files["index.html"],
      sha("<!doctype html><html></html>"),
    );
    assert.equal(manifest.site.cid, "bafytest");
    const catalog = await readFile(releaseCatalog, "utf8");
    const [entry] = manifest.deployments;
    assert.equal(entry.sha256, sha(catalog));
    assert.equal(entry.deployments[0].pool, JSON.parse(catalog).pool);
    assert.ok(
      entry.deployments[0].contracts.find(
        (c) => c.name === "RootTransact16P100Data0",
      ),
    );
    assert.equal(manifest.prover?.path, prefix + "manifest.json");
    assert.equal(Object.keys(manifest.prover!.files).length, 6);
    assert.deepEqual(manifest.binaries, [
      {
        name: "seal",
        target: "x86_64-unknown-linux-gnu",
        sha256: sha("binary bytes"),
        bytes: 12,
      },
    ]);

    // The same inputs give the same digest; any change to the tree changes it.
    const again = await createManifest({
      site,
      cid: "bafytest",
      computeCid: () => "bafytest",
      binaries: [parseBinary(`seal:x86_64-unknown-linux-gnu=${binary}`)],
      commit: "a".repeat(40),
      uncommittedSources: false,
      toolchain: TOOLCHAIN,
    });
    assert.equal(manifestDigest(again.manifest), manifestDigest(manifest));

    const signed = envelope(manifest);
    const clean = await verifyRelease(signed, {
      site,
      binaries: [parseBinary(`seal:x86_64-unknown-linux-gnu=${binary}`)],
      computeCid: () => "bafytest",
    });
    assert.deepEqual(clean.problems, []);

    await writeFile(join(site, "assets/app.js"), "console.log(2)");
    await writeFile(join(site, "extra.js"), "");
    await writeFile(binary, "other bytes");
    const tampered = await verifyRelease(signed, {
      site,
      binaries: [parseBinary(`seal:x86_64-unknown-linux-gnu=${binary}`)],
      computeCid: () => "bafyother",
    });
    assert.deepEqual(tampered.problems, [
      "Changed site file assets/app.js",
      "Extra site file extra.js",
      "The site's SHA256SUMS digest differs from the manifest's",
      "The site's CID is bafyother, the manifest's bafytest",
      "Binary seal x86_64-unknown-linux-gnu differs from the manifest",
    ]);

    const edited = {
      ...signed,
      manifest: { ...manifest, commit: "b".repeat(40) },
    };
    assert.match(
      (await verifyRelease(edited)).problems[0],
      /manifest changed after it was made/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a pinned contract in the wrong verifier role is refused", async () => {
  const catalog = JSON.parse(await readFile(releaseCatalog, "utf8"));
  catalog.sealPool.transactVerifier = catalog.sealPool.consolidateVerifier;
  await assert.rejects(
    catalogDeployments(catalog),
    /Wrong deployed contract for transactVerifier/,
  );
});

test("a changed browser proving runtime is refused", async () => {
  const { root, site } = await fixture();
  try {
    await writeFile(join(site, prefix + "pkg/seal_wasm_bg.wasm"), "changed");
    await assert.rejects(
      createManifest({
        site,
        toolchain: TOOLCHAIN,
        computeCid: noCid,
        commit: null,
        uncommittedSources: false,
      }),
      /changed prover file/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a `make site` output is read with its SHA256SUMS and release record", async () => {
  const { root, site } = await fixture();
  try {
    const packaged = join(root, "package");
    await write(join(packaged, "site"), {
      "index.html": await readFile(join(site, "index.html"), "utf8"),
    });
    const sums = checksums([
      {
        path: "index.html",
        bytes: await readFile(join(packaged, "site/index.html")),
      },
    ]);
    await write(packaged, {
      SHA256SUMS: sums.text,
      "release.json": JSON.stringify({
        cid: "bafypackaged",
        commit: "c".repeat(40),
        sha256sums: sums.digest,
        uncommittedSources: false,
      }),
    });
    await assert.rejects(
      createManifest({
        site: packaged,
        toolchain: TOOLCHAIN,
        computeCid: () => "bafywrong",
      }),
      /release CID differs from the site/,
    );
    await assert.rejects(
      createManifest({
        site: packaged,
        cid: "bafyother",
        toolchain: TOOLCHAIN,
        computeCid: noCid,
      }),
      /supplied CID differs from release.json/,
    );
    const { manifest } = await createManifest({
      site: packaged,
      toolchain: TOOLCHAIN,
      computeCid: noCid,
    });
    assert.equal(manifest.site.cid, "bafypackaged");
    assert.equal(manifest.commit, "c".repeat(40));
    assert.equal(manifest.site.sha256sums, sums.digest);

    await writeFile(join(packaged, "SHA256SUMS"), "0  index.html\n");
    await assert.rejects(
      createManifest({ site: packaged, toolchain: TOOLCHAIN }),
      /SHA256SUMS beside the site does not match/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("k of n signatures: ed25519 and EIP-191 signers, bad and foreign signatures", async () => {
  const { root, site } = await fixture();
  try {
    const { manifest } = await createManifest({
      site,
      cid: "bafytest",
      computeCid: () => "bafytest",
      toolchain: TOOLCHAIN,
      commit: null,
      uncommittedSources: false,
    });
    const signed = envelope(manifest);
    const alice = generateKeyPairSync("ed25519");
    const bob = generateKeyPairSync("ed25519");
    const carol = Wallet.createRandom();
    const policy: SignerPolicy = {
      threshold: 2,
      signers: [
        {
          id: "alice",
          scheme: "ed25519",
          key: alice.publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        {
          id: "bob",
          scheme: "ed25519",
          // A raw 32-byte public key works too.
          key: bob.publicKey
            .export({ type: "spki", format: "der" })
            .subarray(12)
            .toString("hex"),
        },
        { id: "carol", scheme: "eip191", key: carol.address },
      ],
    };
    const pem = (key: typeof alice) =>
      key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    signed.signatures = [
      {
        signer: "alice",
        scheme: "ed25519",
        signature: signEd25519(signed.digest, pem(alice)),
      },
    ];
    let result = await verifyRelease(signed, { policy });
    assert.deepEqual(result.problems, [
      "Signed by 1 of the 2 signers required",
    ]);

    // A hardware wallet signs the same message as a personal_sign (EIP-191).
    signed.signatures.push({
      signer: "carol",
      scheme: "eip191",
      signature: await carol.signMessage(signingMessage(signed.digest)),
    });
    signed.signatures.push({
      signer: "mallory",
      scheme: "ed25519",
      signature: "00",
    });
    result = await verifyRelease(signed, { policy });
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.signatures!.valid, ["alice", "carol"]);
    assert.match(result.notes.join("\n"), /outside the policy: mallory/);

    // A signature over another digest is invalid, and fails the release even above the threshold.
    signed.signatures.push({
      signer: "bob",
      scheme: "ed25519",
      signature: signEd25519("ff".repeat(32), pem(bob)),
    });
    assert.deepEqual(checkSignatures(signed, policy).invalid, ["bob"]);
    assert.deepEqual((await verifyRelease(signed, { policy })).problems, [
      "Invalid signature from bob",
    ]);

    assert.throws(
      () => checkSignatures(signed, { ...policy, threshold: 4 }),
      /threshold must be between 1/,
    );
    assert.throws(
      () =>
        checkSignatures(signed, {
          threshold: 1,
          signers: [{ id: "x", scheme: "rsa", key: "" }],
        }),
      /Unknown scheme rsa/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the Ethereum wallet may retain public previews alongside its one live deployment", async (t) => {
  const { root, site } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["preview-config.json", "preview-base-config.json"])
    await cp(
      new URL("../../../apps/web/public/" + name, import.meta.url),
      join(site, name),
    );
  const { manifest } = await createManifest({ site, computeCid: noCid });
  const previews = manifest.deployments.filter((d) =>
    d.path.startsWith("preview"),
  );
  const live = structuredClone(
    manifest.deployments.find((d) => d.path === "production-config.json")!,
  );
  assert.equal(previews.length, 2);
  assert.equal(singleEthereumDeployment(previews), false);
  live.path = "mainnet-config.json";
  assert.equal(singleEthereumDeployment([...previews, live]), false);
  live.deployments[0].chainId = 1;
  assert.equal(singleEthereumDeployment([...previews, live]), true);
  assert.equal(
    singleEthereumDeployment([
      ...previews,
      live,
      manifest.deployments.find((d) => d.path === "production-config.json")!,
    ]),
    false,
  );
  assert.equal(
    singleEthereumDeployment([{ ...live, path: "other.json" }]),
    false,
  );
  live.deployments.push(previews[0].deployments[0]);
  assert.equal(singleEthereumDeployment([live]), false);
});

test("verify derives the inventories from site bytes even when a changed manifest has a fresh digest", async (t) => {
  const { root, site } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { manifest } = await createManifest({ site, computeCid: noCid });
  for (const [changed, message] of [
    [{ site: { ...manifest.site, count: 1 } }, /file count/],
    [{ site: { ...manifest.site, bytes: 0 } }, /byte total/],
    [{ deployments: [] }, /deployment inventory/],
    [{ prover: null }, /prover inventory/],
  ] satisfies [Partial<typeof manifest>, RegExp][]) {
    const signed = envelope({ ...manifest, ...changed });
    const { problems } = await verifyRelease(signed, {
      site,
      computeCid: noCid,
    });
    assert.match(problems.join(" "), message);
  }
  await writeFile(join(site, "mainnet-config.json"), "{}");
  await assert.rejects(
    createManifest({ site, computeCid: noCid }),
    /Expected one Ethereum deployment/,
  );
});

test("native builds stage the same committed files at the same path in both checkouts", async (t) => {
  const { withNativeSources } = await import("../../build/release-native.ts");
  const dir = await mkdtemp(join(tmpdir(), "seal-native-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = join(dir, "a");
  const b = join(dir, "second-checkout");
  await mkdir(a);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: a, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(a, "input"), dir);
  git("add", "input");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "fixture",
  );
  const commit = git("rev-parse", "HEAD");
  await cp(a, b, { recursive: true });
  await writeFile(join(a, "untracked"), "absent from the archive");
  let first: string | undefined;
  withNativeSources(a, commit, (source, target) => {
    first = source;
    assert.equal(readFileSync(join(source, "input"), "utf8"), dir);
    assert.ok(!existsSync(join(source, "untracked")));
    assert.ok(!existsSync(target));
    assert.throws(() => withNativeSources(b, commit, assert.fail), {
      code: "EEXIST",
    });
    assert.ok(existsSync(join(source, "input")));
  });
  assert.ok(first && !existsSync(first));
  assert.throws(
    () =>
      withNativeSources(b, commit, (source) => {
        assert.equal(source, first);
        throw new Error("test build failed");
      }),
    /test build failed/,
  );
  assert.ok(!existsSync(first));
});

test("native builds select the release package before resolving features", async () => {
  const { nativeCargoArgs, nativeNames, nativeTarget } = await import(
    "../../build/release-native.ts"
  );
  const packages = {
    seal: ["seal-cli", "seal-cli"],
    "seal-intent-service": ["intent-service-rs", "seal-intent-service"],
    "seal-stark": ["crates", "seal-stark-cli"],
  };
  for (const name of nativeNames) {
    const [workspace, pkg] = packages[name];
    assert.deepEqual(nativeCargoArgs(name, "build-dir"), [
      "build",
      "--release",
      "--locked",
      "--target",
      nativeTarget,
      "--manifest-path",
      `${workspace}/Cargo.toml`,
      "--package",
      pkg,
      "--bin",
      name,
      "--target-dir",
      "build-dir",
    ]);
  }
});

async function nativeFixture(t: import("node:test").TestContext) {
  const { nativeNames, nativeInventory, pathMappings } = await import(
    "../../build/release-native.ts"
  );
  const { root, site } = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const commit = "a".repeat(40);
  const dir = join(root, "bin");
  const paths = pathMappings(root, join(root, "cache"), join(root, "rustup"));
  assert.equal(paths[0][0], root);
  for (const name of nativeNames) await writeFile(join(dir, name), name);
  const binaries = nativeInventory(dir, paths);
  const receipt = {
    commit,
    binaries,
    epoch: "1234",
    compiler: `rustc ${TOOLCHAIN.rust} (fixture)
binary: rustc
host: x86_64-unknown-linux-gnu
release: ${TOOLCHAIN.rust}`,
    packages: [
      "binutils",
      "gcc-13",
      "libc6:amd64",
      "libc6-dev:amd64",
      "libgcc-s1:amd64",
      "libssl-dev:amd64",
      "libssl3t64:amd64",
      "pkg-config:amd64",
    ].map((pkg) => pkg + "\t1.0"),
    cpu: {
      seal: "x86-64",
      "seal-intent-service": "x86-64",
      "seal-stark": "x86-64-v3",
    },
  };
  const local = join(dir, "native.json");
  await writeFile(local, JSON.stringify(receipt));
  return {
    root,
    site,
    commit,
    dir,
    binaries,
    paths,
    receipt,
    local,
    nativeNames,
    nativeInventory,
  };
}

test("the native release inventory compares every file, builder input and source commit", async (t) => {
  const {
    root,
    site,
    commit,
    dir,
    binaries,
    paths,
    receipt,
    local,
    nativeInventory,
  } = await nativeFixture(t);
  const { verifyNative } = await import("../../build/release-native.ts");
  const second = join(root, "second.json");
  await writeFile(second, JSON.stringify(receipt));
  const comparison = { path: second, epoch: receipt.epoch };
  assert.deepEqual(
    verifyNative(dir, commit, comparison).map((b) => b.name),
    ["seal", "seal-intent-service", "seal-stark"],
  );
  assert.throws(() => verifyNative(dir, "b".repeat(40)), /source commit/);
  assert.throws(
    () => verifyNative(dir, commit, { ...comparison, epoch: "2345" }),
    /timestamp differs from source/,
  );
  const same = join(root, "same.json");
  await link(local, same);
  for (const other of [local, same])
    assert.throws(
      () => verifyNative(dir, commit, { ...comparison, path: other }),
      /same file/,
    );
  // The binary hashes alone also match a partial or inconsistent build record.
  for (const invalid of [
    { epoch: "yesterday" },
    { epoch: 1234 },
    { compiler: undefined },
    { compiler: receipt.compiler.replace("x86_64", "aarch64") },
    {
      compiler: receipt.compiler.replace(
        "release: " + TOOLCHAIN.rust,
        "release: 1.0.0",
      ),
    },
    { cpu: { ...receipt.cpu, "seal-stark": "native" } },
    { packages: receipt.packages.slice(1) },
    { packages: receipt.packages.map(() => "libc6:amd64\t1") },
    { packages: [...receipt.packages.slice(0, -1), "pkg-config:amd64\t"] },
  ]) {
    await writeFile(local, JSON.stringify({ ...receipt, ...invalid }));
    assert.throws(() => verifyNative(dir, commit), /Native build/);
  }
  await writeFile(local, JSON.stringify(receipt));
  await writeFile(second, JSON.stringify({ ...receipt, epoch: "2345" }));
  assert.throws(() => verifyNative(dir, commit, comparison), /builds differ/);
  const { manifest } = await createManifest({
    site,
    native: dir,
    commit,
    cid: "test",
    computeCid: () => "test",
    uncommittedSources: false,
  });
  assert.deepEqual(manifest.binaries, binaries);
  assert.deepEqual(
    (await verifyRelease(envelope(manifest), { native: dir })).problems,
    [],
  );
  const inputs = verifyNative(dir, commit);
  for (const [i, { name, path }] of inputs.entries()) {
    const rest = inputs.filter((_, j) => j !== i);
    const incomplete = await verifyRelease(envelope(manifest), {
      binaries: rest,
    });
    assert.match(
      incomplete.problems.join(" "),
      new RegExp("Missing binary " + name + ":"),
    );
    await writeFile(path, "X" + name.slice(1));
    assert.throws(() => verifyNative(dir, commit), /bytes differ/);
    assert.match(
      (
        await verifyRelease(envelope(manifest), { binaries: inputs })
      ).problems.join(" "),
      /differs from the manifest/,
    );
    await rm(path);
    assert.throws(() => verifyNative(dir, commit), /ENOENT/);
    await writeFile(path, "");
    assert.throws(() => verifyNative(dir, commit), /Empty binary/);
    for (const [prefix] of paths) {
      await writeFile(path, "compiled from " + prefix + "/src/lib.rs");
      assert.throws(() => nativeInventory(dir, paths), /builder path/);
    }
    await writeFile(path, name);
  }
  const eth = structuredClone(manifest);
  eth.deployments[0].deployments[0].chainId = 1;
  eth.binaries.pop();
  const result = await verifyRelease(envelope(eth), {
    binaries: inputs.slice(0, 2),
  });
  assert.match(result.problems.join(" "), /require --native/);
  assert.match(result.problems.join(" "), /missing seal-stark/);
});

test("installed services match the approved build, including the running image", async (t) => {
  const { root, site, commit, dir, nativeNames } = await nativeFixture(t);
  const { manifest } = await createManifest({
    site,
    native: dir,
    commit,
    cid: "test",
    computeCid: () => "test",
    uncommittedSources: false,
  });
  const signer = generateKeyPairSync("ed25519");
  const policy: SignerPolicy = {
    threshold: 1,
    signers: [
      {
        id: "reviewer",
        scheme: "ed25519",
        key: signer.publicKey
          .export({ type: "spki", format: "pem" })
          .toString(),
      },
    ],
  };
  const privateKey = signer.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  function sign(candidate: typeof manifest) {
    const signed = envelope(candidate);
    const signature = signEd25519(signed.digest, privateKey);
    signed.signatures.push({
      signer: "reviewer",
      scheme: "ed25519",
      signature,
    });
    return signed;
  }
  const signed = sign(manifest);
  const installed: string[] = [];
  for (const name of nativeNames) {
    const path = join(root, "service " + name);
    await writeFile(path, name, { mode: 0o755 });
    installed.push(name + "=" + path);
  }
  const options = { native: dir, installed, policy };
  assert.deepEqual((await verifyRelease(signed, options)).problems, []);
  const check = async (paths: string[]) =>
    (
      await verifyRelease(signed, { ...options, installed: paths })
    ).problems.join(" ");
  const dirty = sign({ ...manifest, uncommittedSources: true });
  assert.match(
    (await verifyRelease(dirty, options)).problems.join(" "),
    /clean release/,
  );
  const unsigned = envelope(manifest);
  assert.match(
    (await verifyRelease(unsigned, options)).problems.join(" "),
    /Signed by 0/,
  );
  for (const missing of [{ policy: undefined }, { native: undefined }]) {
    const result = await verifyRelease(signed, { ...options, ...missing });
    assert.match(result.problems.join(" "), /requires.*--native.*--policy/);
  }
  for (const invalid of [
    installed.slice(1),
    [...installed, installed[0]],
    ["other=other", ...installed.slice(1)],
  ]) {
    assert.match(await check(invalid), /installed executable/i);
  }
  for (const name of nativeNames) {
    const path = join(root, "service " + name);
    await writeFile(path, "X" + name.slice(1));
    assert.match(
      await check(installed),
      new RegExp("Installed executable " + name + " differs"),
    );
    await writeFile(path, name);
    await chmod(path, 0o644);
    assert.match(await check(installed), /executable file/);
    await chmod(path, 0o755);
  }
  const withCli = (file: string) => [file, ...installed.slice(1)];
  await assert.rejects(check(withCli("seal:other=path")), /Use --installed/);
  await assert.rejects(check(withCli("seal=" + join(root, "missing"))), {
    code: "ENOENT",
  });
  assert.match(await check(withCli("seal=" + dir)), /executable file/);
  const manifestPath = join(root, "signed.json");
  const policyPath = join(root, "policy.json");
  await writeFile(manifestPath, JSON.stringify(signed));
  await writeFile(policyPath, JSON.stringify(policy));
  const args = [
    "--manifest",
    manifestPath,
    "--policy",
    policyPath,
    "--native",
    dir,
    ...installed.flatMap((entry) => ["--installed", entry]),
  ];
  assert.equal(await main(["verify", ...args]), 0);
  await assert.rejects(
    main(["create", ...args, "--site", site]),
    /only.*verify/,
  );
  if (process.platform === "linux") {
    // The directory still matches. A running copy of Node is a different image.
    const running = installed.map((entry) =>
      entry.startsWith("seal-intent-service=")
        ? "seal-intent-service=/proc/self/exe"
        : entry,
    );
    assert.match(
      await check(running),
      /Installed executable seal-intent-service differs/,
    );
  }
});
