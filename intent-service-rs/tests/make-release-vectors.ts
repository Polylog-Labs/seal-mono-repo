// Synthetic release-manifest fixtures for the mirror's signature check (src/runtime/mirror/release.rs).
// The keys are public test keys, never release signers.
//   node --experimental-strip-types intent-service-rs/tests/make-release-vectors.ts
import { createPrivateKey, createPublicKey } from "node:crypto";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { Wallet } from "ethers";
import {
  createManifest,
  checkSignatures,
  manifestDigest,
  signEd25519,
  signingMessage,
  type SignedRelease,
  type SignerPolicy,
} from "../../scripts/release/manifest.ts";

const ed25519 = (byte: number) =>
  createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32, byte),
    ]),
    format: "der",
    type: "pkcs8",
  });
const raw = (key: ReturnType<typeof ed25519>) =>
  createPublicKey(key)
    .export({ format: "der", type: "spki" })
    .subarray(12)
    .toString("hex");
const pem = (key: ReturnType<typeof ed25519>) =>
  createPublicKey(key).export({ format: "pem", type: "spki" }).toString();

const alice = new Wallet(`0x${"11".repeat(32)}`);
const bob = ed25519(0x22);
const carol = ed25519(0x33);
const mallory = ed25519(0x44);
const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
// Use the browser build and the release catalog. The signing keys and CID are test fixtures.
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
await import("../../scripts/build/build-proof-workers.ts");
const site = await mkdtemp(join(tmpdir(), "seal-release-vector-"));
const manifest = await (async () => {
  try {
    await cp(
      new URL("../../apps/web/public/prover/", import.meta.url),
      join(site, "prover"),
      { recursive: true },
    );
    await cp(
      new URL("../../config/sepolia/testnet-config.json", import.meta.url),
      join(site, "testnet-config.json"),
    );
    await writeFile(join(site, "index.html"), "<!doctype html>");
    await writeFile(join(site, "app-é.js"), "// UTF-8 signature fixture\n");
    return (
      await createManifest({
        site,
        cid,
        commit: null,
        uncommittedSources: false,
        toolchain: { node: "22.23.5", rust: "1.94.1", nodeUsed: "22.23.5" },
      })
    ).manifest;
  } finally {
    await rm(site, { recursive: true, force: true });
  }
})();
const digest = manifestDigest(manifest);
const message = signingMessage(digest);
const policy: SignerPolicy = {
  threshold: 2,
  signers: [
    { id: "alice", scheme: "eip191", key: alice.address },
    { id: "bob", scheme: "ed25519", key: raw(bob) },
    { id: "carol", scheme: "ed25519", key: pem(carol) },
  ],
};
const signatures = {
  alice: {
    signer: "alice",
    scheme: "eip191",
    signature: await alice.signMessage(message),
  },
  bob: {
    signer: "bob",
    scheme: "ed25519",
    signature: signEd25519(
      digest,
      bob.export({ format: "pem", type: "pkcs8" }).toString(),
    ),
  },
  // Base64, as `decode` in manifest.ts also accepts.
  carol: {
    signer: "carol",
    scheme: "ed25519",
    signature: Buffer.from(
      signEd25519(
        digest,
        carol.export({ format: "pem", type: "pkcs8" }).toString(),
      ),
      "hex",
    ).toString("base64"),
  },
  mallory: {
    signer: "mallory",
    scheme: "ed25519",
    signature: signEd25519(
      digest,
      mallory.export({ format: "pem", type: "pkcs8" }).toString(),
    ),
  },
};
const release: SignedRelease = {
  manifest,
  digest,
  signatures: [signatures.alice, signatures.bob],
};
const check = checkSignatures(release, policy);
if (!check.met) throw new Error("The fixture release does not verify");
const policyCases = [
  {
    name: "independent Ethereum and Ed25519 keys",
    accepted: true,
    threshold: 3,
    signers: policy.signers,
  },
  ...[
    [
      "an Ethereum address with another ID and case",
      alice.address.toLowerCase(),
    ],
    [
      "an Ed25519 key with another ID and hex encoding",
      "0x" + raw(bob).toUpperCase(),
    ],
    ["an Ed25519 key in PEM and raw hex", raw(carol)],
  ].map(([name, key], i) => ({
    name,
    accepted: false,
    threshold: 2,
    signers: [policy.signers[i], { ...policy.signers[i], id: "alias", key }],
  })),
];
await writeFile(
  new URL("./release-vectors.json", import.meta.url),
  JSON.stringify(
    { policy, policyCases, release, signatures, message },
    null,
    2,
  ) + "\n",
);
