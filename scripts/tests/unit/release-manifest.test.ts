import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Wallet } from "ethers";
import { checksums } from "../../lib/mirror.ts";
import {
  checkPolicy,
  checkSignatures,
  createManifest,
  envelope,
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
const PROOF = '{"version":1,"circuits":{}}\n';
const TOOLCHAIN = { node: "22.23.5", rust: "1.94.1", nodeUsed: "22.23.5" };
const noCid = () => null;

async function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}
const config = (pin = sha(PROOF)) =>
  JSON.stringify({
    version: 1,
    deploymentId: "ethereum",
    chainId: 1,
    pool: "0x0000000000000000000000000000000000000001",
    proofManifestSha256: pin,
    proofBundlePath: "/proof-bundles/account/",
    proofProfiles: [
      {
        id: "small2",
        manifestSha256: pin,
        bundlePath: "/proof-bundles/account/",
      },
    ],
  });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "seal-release-"));
  const site = join(root, "dist");
  await write(site, {
    "index.html": "<!doctype html><html></html>",
    "assets/app.js": "console.log(1)",
    "production-config.json": config(),
    "proof-bundles/account/proof-manifest.json": PROOF,
  });
  await write(root, { "bin/seal": "binary bytes" });
  return { root, site, binary: join(root, "bin/seal") };
}

test("a manifest names every site file, the catalog, its proof manifests and the binaries", async () => {
  const { root, site, binary } = await fixture();
  try {
    const { manifest, warnings } = await createManifest({
      site,
      cid: "bafytest",
      binaries: [parseBinary(`seal:x86_64-unknown-linux-gnu=${binary}`)],
      commit: "a".repeat(40),
      uncommittedSources: false,
      toolchain: TOOLCHAIN,
    });
    assert.deepEqual(warnings, []);
    assert.equal(manifest.site.count, 4);
    assert.equal(
      manifest.site.files["index.html"],
      sha("<!doctype html><html></html>"),
    );
    assert.equal(manifest.site.cid, "bafytest");
    assert.deepEqual(manifest.deployments, [
      {
        path: "production-config.json",
        sha256: sha(config()),
        deployments: [
          {
            deploymentId: "ethereum",
            chainId: 1,
            pool: "0x0000000000000000000000000000000000000001",
            proofManifestSha256: sha(PROOF),
            proofProfiles: [{ id: "small2", manifestSha256: sha(PROOF) }],
          },
        ],
      },
    ]);
    assert.deepEqual(manifest.proofManifests, [
      { path: "proof-bundles/account/proof-manifest.json", sha256: sha(PROOF) },
    ]);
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

test("a catalog that pins a proof manifest the site does not serve is refused", async () => {
  const { root, site } = await fixture();
  try {
    await writeFile(
      join(site, "production-config.json"),
      config("ab".repeat(32)),
    );
    await assert.rejects(
      createManifest({
        site,
        toolchain: TOOLCHAIN,
        computeCid: noCid,
        commit: null,
        uncommittedSources: false,
      }),
      /pins proof manifest abab/,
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
    const { manifest } = await createManifest({
      site: packaged,
      toolchain: TOOLCHAIN,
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
