// Synthetic release-manifest fixtures for the mirror's signature check (src/runtime/mirror/release.rs).
// The keys are public test keys, never release signers.
//   node --experimental-strip-types intent-service-rs/tests/make-release-vectors.ts
import { createPrivateKey, createPublicKey } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Wallet } from "ethers";
import {
  FORMAT,
  checkSignatures,
  manifestDigest,
  signEd25519,
  signingMessage,
  type ReleaseManifest,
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
const manifest: ReleaseManifest = {
  format: FORMAT,
  version: 1,
  commit: "0123456789abcdef0123456789abcdef01234567",
  uncommittedSources: false,
  toolchain: { node: "24.11.1", rust: "1.94.1", nodeUsed: "24.11.1" },
  site: {
    cid,
    count: 3,
    bytes: 4242,
    sha256sums: "ab".repeat(32),
    files: {
      "index.html": "01".repeat(32),
      "assets/app-é.js": "02".repeat(32),
      "Z.txt": "03".repeat(32),
    },
  },
  deployments: [
    {
      path: "deployments.json",
      sha256: "04".repeat(32),
      deployments: [
        {
          deploymentId: "sepolia-1",
          chainId: 11155111,
          pool: "0x0000000000000000000000000000000000000100",
          proofManifestSha256: null,
          proofProfiles: [{ id: "small1", manifestSha256: "05".repeat(32) }],
        },
      ],
    },
  ],
  proofManifests: [
    { path: "proofs/proof-manifest.json", sha256: "06".repeat(32) },
  ],
  binaries: [
    {
      name: "seal",
      target: "x86_64-unknown-linux-gnu",
      sha256: "07".repeat(32),
      bytes: 99,
    },
  ],
};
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
await writeFile(
  new URL("./release-vectors.json", import.meta.url),
  JSON.stringify({ policy, release, signatures, message }, null, 2) + "\n",
);
