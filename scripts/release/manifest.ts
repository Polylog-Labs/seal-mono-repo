/**
 * Release manifests: one document that names everything a SEAL release ships, so a user, a mirror
 * operator or a probe can check what they were served against what the signers approved.
 *
 *   node --experimental-strip-types scripts/release/manifest.ts create --site DIR [options]
 *   node --experimental-strip-types scripts/release/manifest.ts verify --manifest FILE [options]
 *   node --experimental-strip-types scripts/release/manifest.ts digest --manifest FILE
 *   node --experimental-strip-types scripts/release/manifest.ts check-policy --policy FILE
 *   node --experimental-strip-types scripts/release/manifest.ts sign --manifest FILE --signer ID --key PEM
 *   node --experimental-strip-types scripts/release/manifest.ts attach --manifest FILE --signer ID --scheme S --signature SIG
 *
 * A manifest covers the site's files (SHA-256 each, the SHA256SUMS digest and the IPFS CID), the
 * deployment catalogs the app loads (each file's SHA-256 and the contract runtimes it selects), every
 * pinned browser prover file, and the CLI, relayer and batch prover binaries. Signatures are detached from it:
 * each signs `seal-release-manifest-v2:<digest>`, where the digest is the SHA-256 of the
 * manifest's canonical JSON, and a release is accepted when k of the n signers in a policy file
 * signed it. Schemes are pluggable (`SCHEMES`); see scripts/release/README.md.
 *
 * It builds and checks files only. It never publishes, pins or deploys anything.
 */
import {
  checkEthereumWallet,
  mainnetWalletInventory,
} from "./ethereum-wallet.ts";
import { walletBuildRecord } from "../lib/wallet-inputs.ts";
import { verifyDeploymentRoles } from "../lib/deployment-roles.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";
import { constants, existsSync } from "node:fs";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getAddress, verifyMessage } from "ethers";
import { canonicalJson, sha256Hex } from "../lib/deploy-plan.ts";
import {
  nativeNames,
  nativeTarget,
  verifyNative,
} from "../build/release-native.ts";
import { starkProverVersion } from "../build/stark-prover-version.ts";
import {
  checksums,
  isDeploymentConfig,
  siteCid,
  siteFiles,
} from "../lib/mirror.ts";

export const FORMAT = "seal-release-manifest";
export const SIGNING_DOMAIN = "seal-release-manifest-v2";
const repository = resolve(import.meta.dirname, "../..");

export type Deployment = {
  deploymentId: string | null;
  chainId: number;
  pool: string;
  contracts: { address: string; codeHash: string; name?: string }[];
};
export type ReleaseManifest = {
  format: typeof FORMAT;
  version: 2;
  commit: string | null;
  uncommittedSources: boolean;
  /** The pinned toolchain (config/node-version, the Makefile's Rust), and the Node that built the manifest. */
  toolchain: { node: string | null; rust: string | null; nodeUsed: string };
  site: {
    cid: string | null;
    count: number;
    bytes: number;
    /** SHA-256 of the SHA256SUMS text, as `just mirror-package` writes it. */
    sha256sums: string;
    files: Record<string, string>;
  };
  /** Deployment catalogs and configurations in the site: what the app connects to. */
  deployments: { path: string; sha256: string; deployments: Deployment[] }[];
  prover: {
    batchRootKey: { path: string; sha256: string };
    path: string;
    sha256: string;
    files: Record<string, string>;
  } | null;
  binaries: {
    name: string;
    target: string | null;
    sha256: string;
    bytes: number;
  }[];
};
export type Signature = { signer: string; scheme: string; signature: string };
export type SignedRelease = {
  manifest: ReleaseManifest;
  digest: string;
  signatures: Signature[];
};
export type SignerPolicy = {
  threshold: number;
  signers: { id: string; scheme: string; key: string }[];
};
export type BinaryInput = { name: string; target: string | null; path: string };

export function manifestDigest(manifest: ReleaseManifest) {
  assert.ok(
    manifest?.format === FORMAT && manifest.version === 2,
    "Expected a SEAL v2 release manifest",
  );
  return sha256Hex(canonicalJson(manifest));
}
export const signingMessage = (digest: string) => `${SIGNING_DOMAIN}:${digest}`;

/** The site directory of a build: a `make site` output (with `site/`) or a plain build. */
export async function siteLayout(directory: string) {
  const packaged = join(directory, "site");
  if (
    existsSync(join(packaged, "index.html")) &&
    existsSync(join(directory, "release.json"))
  )
    return {
      site: packaged,
      release: JSON.parse(
        await readFile(join(directory, "release.json"), "utf8"),
      ),
      sums: await readFile(join(directory, "SHA256SUMS"), "utf8").catch(
        () => null,
      ),
    };
  assert.ok(
    existsSync(join(directory, "index.html")),
    `No index.html in ${directory}`,
  );
  return { site: directory, release: null, sums: null };
}

export async function hashSite(site: string) {
  const files = await Promise.all(
    (await siteFiles(site)).map(async (path) => ({
      path,
      bytes: new Uint8Array(await readFile(join(site, path))),
    })),
  );
  return {
    files: Object.fromEntries(
      files.map((file) => [file.path, sha256Hex(file.bytes)]),
    ),
    sums: checksums(files),
    bytes: files.reduce((total, file) => total + file.bytes.length, 0),
  };
}

/** Join the wallet inventory, relayer dependencies and creation records by address. */
export async function catalogDeployments(value: any): Promise<Deployment[]> {
  const configs =
    value.kind === "seal-deployments" ? value.deployments : [value];
  return Promise.all(
    configs.map(async (config: any) => {
      const result: Deployment = {
        deploymentId: config.deploymentId ?? null,
        chainId: config.chainId,
        pool: config.pool,
        contracts: [],
      };
      if (config.preview === true) {
        assert.equal(
          getAddress(config.pool),
          "0x" + "0".repeat(40),
          "A preview must have a zero pool",
        );
        return result;
      }
      const network =
        config.chainId === 1
          ? "ethereum"
          : config.chainId === 8453
            ? "base"
            : config.chainId === 11155111
              ? "sepolia"
              : null;
      assert.ok(
        network && config.local === false,
        "Select a public release deployment",
      );
      const dir = join(repository, "config", network);
      const read = async (file: string) =>
        JSON.parse(await readFile(join(dir, file), "utf8"));
      const [pins, receipts] = await Promise.all([
        read("relayer-pins.json"),
        read("deployment-receipts.json"),
      ]);
      for (const record of [config.sealPool, pins, receipts]) {
        assert.equal(
          record.chainId,
          config.chainId,
          "Release deployment chain mismatch",
        );
        assert.equal(
          getAddress(record.pool),
          getAddress(config.pool),
          "Release deployment pool mismatch",
        );
      }
      const contracts = new Map<string, Deployment["contracts"][number]>();
      const add = (address: string, hash: unknown, name?: string) => {
        const key = getAddress(address);
        assert.ok(
          typeof hash === "string" &&
            /^0x[0-9a-f]{64}$/.test(hash) &&
            !/^0x0+$/.test(hash),
          "Invalid runtime hash",
        );
        const known = contracts.get(key);
        if (known)
          assert.equal(
            known.codeHash,
            hash,
            "Conflicting release runtime hashes",
          );
        contracts.set(key, {
          address: key,
          codeHash: hash,
          ...(name ? { name } : known?.name ? { name: known.name } : {}),
        });
      };
      for (const contract of receipts.contracts)
        add(contract.address, contract.codeHash, contract.name);
      for (const [address, hash] of Object.entries(pins.codeHashes))
        add(address, hash);
      for (const inventory of [config.codeHashes, config.sealPool.codeHashes])
        for (const [address, hash] of Object.entries(inventory))
          assert.equal(
            contracts.get(getAddress(address))?.codeHash,
            hash,
            "Wallet runtime differs from release records",
          );
      verifyDeploymentRoles(config.sealPool, contracts);
      // Mainnet margin generations are pinned in the reviewed wallet file,
      // separately from the original core receipts.
      if (network !== "sepolia")
        for (const generation of config.sealPool.marginAdapters ?? [])
          for (const [address, hash] of Object.entries(generation.codeHashes))
            add(address, hash);
      result.contracts = Array.from(contracts.values()).sort((a, b) =>
        a.address < b.address ? -1 : 1,
      );
      return result;
    }),
  );
}

/** Verify the shipped browser runtime and both WASM editions against the release source pins. */
export async function releaseProver(
  files: Record<string, string>,
  required: boolean,
): Promise<ReleaseManifest["prover"]> {
  const prefix = "prover/" + starkProverVersion() + "/";
  const path = prefix + "manifest.json";
  if (
    !required &&
    !Object.keys(files).some((name) => name.startsWith("prover/"))
  )
    return null;
  const bytes = await readFile(
    join(repository, "releases/prover/seal-wasm/manifest.json"),
  );
  const digest = sha256Hex(bytes);
  assert.equal(
    files[path],
    digest,
    "Missing or changed pinned browser prover manifest",
  );
  const pins = JSON.parse(bytes.toString());
  const runtime: Record<string, string> = {};
  for (const [file, pin] of Object.entries(pins.files) as [
    string,
    { sha256: string },
  ][]) {
    const served = prefix + file;
    assert.equal(
      files[served],
      pin.sha256,
      "Missing or changed prover file " + file,
    );
    runtime[served] = pin.sha256;
  }
  const worker = prefix + "stark-prover.js";
  assert.ok(files[worker], "Missing browser prover worker");
  runtime[worker] = files[worker];
  const key =
    "seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key";
  const batchRootKey = {
    path: key,
    sha256: sha256Hex(await readFile(join(repository, key))),
  };
  return { path, sha256: digest, files: runtime, batchRootKey };
}

async function deploymentFiles(site: string, files: Record<string, string>) {
  const deployments: ReleaseManifest["deployments"] = [];
  for (const path of Object.keys(files).filter(
    (name) => name.endsWith(".json") && !name.includes("/"),
  )) {
    const bytes = await readFile(join(site, path));
    assert.equal(
      sha256Hex(bytes),
      files[path],
      "Site JSON changed during release check",
    );
    const value = JSON.parse(bytes.toString());
    if (isDeploymentConfig(value))
      deployments.push({
        path,
        sha256: files[path],
        deployments: await catalogDeployments(value),
      });
  }
  return deployments;
}

async function siteInventory(site: string, files: Record<string, string>) {
  const deployments = await deploymentFiles(site, files);
  const prover = await releaseProver(
    files,
    deployments.some((entry) =>
      entry.deployments.some((deployment) => deployment.contracts.length > 0),
    ),
  );
  if (
    mainnetRelease(deployments) ||
    files["mainnet-config.json"] ||
    files["networks-config.json"]
  ) {
    assert.ok(
      mainnetWalletInventory(deployments, files),
      "Expected one Ethereum deployment in mainnet-config.json or the complete network catalog",
    );
  }
  return { deployments, prover };
}

export async function hashBinary(binary: BinaryInput) {
  const bytes = await readFile(binary.path);
  assert.ok(bytes.length, "Empty binary " + binary.name);
  return {
    name: binary.name,
    target: binary.target,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
  };
}

/** `name=path` or `name:target=path`, e.g. `seal:x86_64-unknown-linux-gnu=seal-cli/target/release/seal`. */
export function parseBinary(value: string): BinaryInput {
  const match = value.match(/^([A-Za-z0-9_.-]+)(?::([A-Za-z0-9_.-]+))?=(.+)$/);
  assert.ok(match, `Use --binary NAME[:TARGET]=PATH, not ${value}`);
  return { name: match[1], target: match[2] ?? null, path: match[3] };
}

function git(...args: string[]) {
  try {
    return execFileSync("git", args, {
      cwd: repository,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

export async function pinnedToolchain(root = repository) {
  const node =
    (
      await readFile(join(root, "config/node-version"), "utf8").catch(() => "")
    ).trim() || null;
  const make = await readFile(join(root, "Makefile"), "utf8").catch(() => "");
  const rust =
    make.match(/^RELAYER_RUST_VERSION\s*:?=\s*(\S+)\s*$/m)?.[1] ?? null;
  return { node, rust, nodeUsed: process.versions.node };
}

function mainnetRelease(deployments: ReleaseManifest["deployments"]) {
  return deployments.some((entry) =>
    entry.deployments.some(
      (d) => (d.chainId === 1 || d.chainId === 8453) && d.contracts.length > 0,
    ),
  );
}

function releaseInputs(
  options: { binaries?: BinaryInput[]; native?: string },
  commit: string | null,
) {
  if (!options.native) return options.binaries ?? [];
  assert.ok(!options.binaries?.length, "Supply --native or --binary, not both");
  assert.ok(
    commit && /^[a-f0-9]{40}$/.test(commit),
    "Expected a full source commit",
  );
  return verifyNative(options.native, commit);
}

export async function createManifest(options: {
  site: string;
  cid?: string | null;
  binaries?: BinaryInput[];
  native?: string;
  commit?: string | null;
  uncommittedSources?: boolean;
  toolchain?: ReleaseManifest["toolchain"];
  computeCid?: (site: string) => string | null;
}): Promise<{ manifest: ReleaseManifest; warnings: string[] }> {
  const layout = await siteLayout(options.site);
  const hashed = await hashSite(layout.site);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (layout.sums !== null && layout.sums !== hashed.sums.text)
    problems.push(
      "SHA256SUMS beside the site does not match its files: package it again",
    );
  if (
    layout.release?.sha256sums &&
    layout.release.sha256sums !== hashed.sums.digest
  )
    problems.push("release.json's sha256sums does not match the site's files");
  const { deployments, prover } = await siteInventory(
    layout.site,
    hashed.files,
  );
  assert.equal(
    problems.length,
    0,
    `Not a consistent release:\n- ${problems.join("\n- ")}`,
  );
  const supplied = options.cid ?? layout.release?.cid ?? null;
  const computed = (options.computeCid ?? siteCid)(layout.site);
  if (computed && supplied)
    assert.equal(
      computed,
      supplied,
      "The supplied release CID differs from the site",
    );
  if (layout.release?.cid && options.cid)
    assert.equal(
      options.cid,
      layout.release.cid,
      "The supplied CID differs from release.json",
    );
  const cid = computed ?? supplied;
  if (!cid)
    warnings.push("No CID: install Kubo, or pass --cid from `make site`");
  const toolchain = options.toolchain ?? (await pinnedToolchain());
  if (toolchain.node && toolchain.node !== toolchain.nodeUsed)
    warnings.push(
      `Built with Node ${toolchain.nodeUsed}, not the pinned ${toolchain.node}`,
    );
  const commit =
    options.commit !== undefined
      ? options.commit
      : (layout.release?.commit ?? git("rev-parse", "HEAD"));
  const uncommittedSources =
    options.uncommittedSources ??
    layout.release?.uncommittedSources ??
    (
      git(
        "status",
        "--porcelain",
        "--",
        "apps",
        "seal-pool/packages/sdk",
        "seal-cli",
        "intent-service-rs",
      ) ?? "x"
    ).length > 0;
  if (uncommittedSources) warnings.push("Built from uncommitted sources");
  if (mainnetRelease(deployments)) {
    assert.ok(
      options.native,
      "Ethereum releases require --native DIR with all three release binaries",
    );
    assert.equal(uncommittedSources, false, "Use a clean release checkout");
    await checkEthereumWallet(
      repository,
      layout.site,
      hashed.files,
      commit,
      toolchain,
    );
  }
  const binaries = await Promise.all(
    releaseInputs(options, commit).map(hashBinary),
  );
  const names = binaries.map(
    (binary) => `${binary.name}:${binary.target ?? ""}`,
  );
  assert.equal(
    new Set(names).size,
    names.length,
    "Each binary name and target once",
  );
  return {
    manifest: {
      format: FORMAT,
      version: 2,
      commit,
      uncommittedSources,
      toolchain,
      site: {
        cid,
        count: Object.keys(hashed.files).length,
        bytes: hashed.bytes,
        sha256sums: hashed.sums.digest,
        files: hashed.files,
      },
      deployments,
      prover,
      binaries,
    },
    warnings,
  };
}

export const envelope = (manifest: ReleaseManifest): SignedRelease => ({
  manifest,
  digest: manifestDigest(manifest),
  signatures: [],
});

// ---------------------------------------------------------------------------
// Signatures. A scheme checks one signature over the signing message for one signer's key.
// Hardware keys plug in here: eip191 is what a Ledger, Trezor or Safe owner's wallet produces
// (`cast wallet sign --ledger "<message>"`); ed25519 covers software keys and rehearsals.

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
function ed25519Key(key: string): KeyObject {
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(key))
    return createPublicKey({
      key: Buffer.concat([
        ED25519_SPKI,
        Buffer.from(key.replace(/^0x/, ""), "hex"),
      ]),
      format: "der",
      type: "spki",
    });
  assert.ok(key.trimStart().startsWith("-----BEGIN PUBLIC KEY-----"));
  const publicKey = createPublicKey(key);
  assert.equal(publicKey.asymmetricKeyType, "ed25519");
  return publicKey;
}
function ethereumSigner(key: string) {
  const encoded = key.trim().toLowerCase();
  assert.match(encoded, /^(0x)?[0-9a-f]{40}$/);
  return getAddress(encoded);
}
const decode = (signature: string) =>
  Buffer.from(
    signature.replace(/^0x/, ""),
    /^(0x)?[0-9a-fA-F]+$/.test(signature) ? "hex" : "base64",
  );

export const SCHEMES: Record<
  string,
  (message: string, signature: string, key: string) => boolean
> = {
  ed25519: (message, signature, key) =>
    verifyBytes(null, Buffer.from(message), ed25519Key(key), decode(signature)),
  eip191: (message, signature, key) =>
    getAddress(verifyMessage(message, signature)) === ethereumSigner(key),
};

export function signEd25519(digest: string, privateKeyPem: string): string {
  return signBytes(
    null,
    Buffer.from(signingMessage(digest)),
    createPrivateKey(privateKeyPem),
  ).toString("hex");
}

export function checkPolicy(policy: SignerPolicy) {
  assert.ok(
    Array.isArray(policy.signers) && policy.signers.length > 0,
    "The policy names no signers",
  );
  const ids = policy.signers.map((signer) => signer.id);
  assert.equal(new Set(ids).size, ids.length, "Each signer once");
  const keys = new Set<string>();
  for (const signer of policy.signers) {
    assert.ok(
      Object.hasOwn(SCHEMES, signer.scheme),
      `Unknown scheme ${signer.scheme} for ${signer.id}`,
    );
    let key: string;
    try {
      key =
        signer.scheme === "ed25519"
          ? ed25519Key(signer.key)
              .export({ format: "der", type: "spki" })
              .toString("hex")
          : ethereumSigner(signer.key);
    } catch (cause) {
      throw new Error(`Invalid ${signer.scheme} public key for ${signer.id}`, {
        cause,
      });
    }
    const identity = `${signer.scheme}:${key}`;
    assert.ok(!keys.has(identity), `Duplicate signing key for ${signer.id}`);
    keys.add(identity);
  }
  assert.ok(
    Number.isInteger(policy.threshold) &&
      policy.threshold >= 1 &&
      policy.threshold <= keys.size,
    "The threshold must be between 1 and the number of distinct signing keys",
  );
}

/** Which signers in the policy signed this digest; a bad signature from one of them is a problem. */
export function checkSignatures(signed: SignedRelease, policy: SignerPolicy) {
  checkPolicy(policy);
  const message = signingMessage(signed.digest);
  const valid = new Set<string>();
  const invalid: string[] = [];
  const unknown: string[] = [];
  for (const signature of signed.signatures ?? []) {
    const signer = policy.signers.find((item) => item.id === signature.signer);
    if (!signer || signer.scheme !== signature.scheme) {
      unknown.push(signature.signer);
      continue;
    }
    let ok = false;
    try {
      ok = SCHEMES[signer.scheme](message, signature.signature, signer.key);
    } catch {
      ok = false;
    }
    if (ok) valid.add(signer.id);
    else invalid.push(signer.id);
  }
  return {
    valid: [...valid],
    invalid,
    unknown,
    met: valid.size >= policy.threshold && invalid.length === 0,
  };
}

/** Check the operator's final paths separately from the build directory.
 * Open once so a symlink (including /proc/PID/exe) cannot change between
 * checking the file type and hashing the bytes on the same descriptor.
 */
async function installedProblems(manifest: ReleaseManifest, entries: string[]) {
  const files = entries.map((value) => {
    assert.match(
      value,
      /^[A-Za-z0-9_.-]+=.+$/,
      "Use --installed NAME=PATH for each installed executable",
    );
    return parseBinary(value);
  });
  if (
    files.length !== nativeNames.length ||
    nativeNames.some((name) => !files.some((f) => f.name === name))
  )
    return ["Supply each installed executable once with --installed NAME=PATH"];
  const problems: string[] = [];
  for (const { name, path } of files) {
    const expected = manifest.binaries.find(
      (b) => b.name === name && b.target === nativeTarget,
    );
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || !(info.mode & 0o111))
        problems.push(name + " must be an executable file");
      else if (
        !expected ||
        info.size !== expected.bytes ||
        sha256Hex(await file.readFile()) !== expected.sha256
      )
        problems.push(
          "Installed executable " + name + " differs from the manifest",
        );
    } finally {
      await file.close();
    }
  }
  return problems;
}

/** Everything a verifier can check: the digest, the files given, and the signatures. */
export async function verifyRelease(
  signed: SignedRelease,
  options: {
    site?: string;
    binaries?: BinaryInput[];
    native?: string;
    installed?: string[];
    policy?: SignerPolicy;
    computeCid?: (site: string) => string | null;
  } = {},
) {
  const problems: string[] = [];
  const notes: string[] = [];
  const { manifest } = signed;
  if (manifest?.format !== FORMAT || manifest.version !== 2)
    return {
      problems: ["Not a SEAL release manifest"],
      notes,
      signatures: null as ReturnType<typeof checkSignatures> | null,
    };
  if (manifestDigest(manifest) !== signed.digest)
    problems.push(
      "The digest is not the manifest's: the manifest changed after it was made",
    );
  const mainnet =
    mainnetRelease(manifest.deployments) ||
    Object.hasOwn(manifest.site.files, "networks-config.json") ||
    Object.hasOwn(manifest.site.files, "mainnet-config.json");
  if (options.site) {
    const layout = await siteLayout(options.site);
    const hashed = await hashSite(layout.site);
    for (const [path, sha256] of Object.entries(manifest.site.files))
      if (hashed.files[path] === undefined)
        problems.push(`Missing site file ${path}`);
      else if (hashed.files[path] !== sha256)
        problems.push(`Changed site file ${path}`);
    for (const path of Object.keys(hashed.files))
      if (manifest.site.files[path] === undefined)
        problems.push(`Extra site file ${path}`);
    if (hashed.sums.digest !== manifest.site.sha256sums)
      problems.push("The site's SHA256SUMS digest differs from the manifest's");
    else if (!problems.length) {
      if (
        manifest.site.bytes !== hashed.bytes ||
        manifest.site.count !== Object.keys(hashed.files).length
      )
        problems.push("Wrong site file count or byte total");
      try {
        const { deployments, prover } = await siteInventory(
          layout.site,
          hashed.files,
        );
        if (canonicalJson(deployments) !== canonicalJson(manifest.deployments))
          problems.push("Site deployment inventory differs from the manifest");
        if (canonicalJson(prover) !== canonicalJson(manifest.prover))
          problems.push("Site prover inventory differs from the manifest");
        if (mainnetRelease(deployments))
          await checkEthereumWallet(
            repository,
            layout.site,
            hashed.files,
            manifest.commit,
            manifest.toolchain,
          );
      } catch (error) {
        problems.push("Site verification failed: " + (error as Error).message);
      }
    }
    if (manifest.site.cid) {
      const cid = (options.computeCid ?? siteCid)(layout.site);
      if (cid === null)
        notes.push("CID not recomputed: install Kubo to check it");
      else if (cid !== manifest.site.cid)
        problems.push(
          `The site's CID is ${cid}, the manifest's ${manifest.site.cid}`,
        );
    }
  } else notes.push("Site files not checked: pass --site");
  const supplied = releaseInputs(options, manifest.commit);
  const id = (b: { name: string; target: string | null }) =>
    b.name + ":" + (b.target ?? "");
  const inputs = new Set(supplied.map(id));
  if (
    inputs.size !== supplied.length ||
    new Set(manifest.binaries.map(id)).size !== manifest.binaries.length
  )
    problems.push("Duplicate binary name and target");
  for (const listed of manifest.binaries)
    if (!inputs.has(id(listed))) problems.push("Missing binary " + id(listed));
  if (mainnet) {
    if (
      !mainnetWalletInventory(manifest.deployments, manifest.site.files) ||
      !manifest.site.files[walletBuildRecord]
    )
      problems.push("Incomplete Ethereum wallet inventory");
    if (!options.native)
      problems.push("Ethereum releases require --native DIR");
    if (manifest.uncommittedSources !== false)
      problems.push("Uncommitted Ethereum release");
    for (const name of nativeNames)
      if (
        !manifest.binaries.some(
          (b) => b.name === name && b.target === nativeTarget,
        )
      )
        problems.push("Incomplete Ethereum manifest: missing " + name);
  }
  for (const binary of supplied) {
    const listed = manifest.binaries.find(
      (item) => item.name === binary.name && item.target === binary.target,
    );
    const actual = await hashBinary(binary);
    if (!listed)
      problems.push(
        `Binary ${binary.name} ${binary.target ?? ""} is not in the manifest`,
      );
    else if (listed.bytes !== actual.bytes || listed.sha256 !== actual.sha256)
      problems.push(
        `Binary ${binary.name} ${binary.target ?? ""} differs from the manifest`,
      );
  }
  let signatures: ReturnType<typeof checkSignatures> | null = null;
  if (options.policy) {
    signatures = checkSignatures(signed, options.policy);
    if (signatures.invalid.length)
      problems.push(`Invalid signature from ${signatures.invalid.join(", ")}`);
    if (signatures.valid.length < options.policy.threshold)
      problems.push(
        `Signed by ${signatures.valid.length} of the ${options.policy.threshold} signers required`,
      );
    if (signatures.unknown.length)
      notes.push(
        `Ignored signatures from signers outside the policy: ${signatures.unknown.join(", ")}`,
      );
  } else notes.push("Signatures not checked: pass --policy");
  if (options.installed) {
    if (!options.native || !options.policy)
      problems.push("Checking installed files requires --native and --policy");
    else if (manifest.uncommittedSources !== false)
      problems.push("Installed files require a clean release commit");
    else if (!problems.length)
      problems.push(...(await installedProblems(manifest, options.installed)));
  }
  return { problems, notes, signatures };
}

// ---------------------------------------------------------------------------

const readJson = async (path: string) =>
  JSON.parse(await readFile(resolve(path), "utf8"));
async function save(path: string, value: unknown) {
  await mkdir(dirname(resolve(path)), { recursive: true });
  await writeFile(resolve(path), JSON.stringify(value, null, 2) + "\n");
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      site: { type: "string" },
      cid: { type: "string" },
      binary: { type: "string", multiple: true },
      native: { type: "string" },
      installed: { type: "string", multiple: true },
      out: { type: "string" },
      manifest: { type: "string" },
      policy: { type: "string" },
      signer: { type: "string" },
      key: { type: "string" },
      scheme: { type: "string" },
      signature: { type: "string" },
    },
  });
  assert.ok(
    !values.installed || command === "verify",
    "--installed is only valid for verify",
  );
  const binaries = (values.binary ?? []).map(parseBinary);
  switch (command) {
    case "create": {
      assert.ok(
        values.site,
        "create needs --site DIR (a `make site` output or a web build)",
      );
      for (const binary of binaries)
        assert.ok(
          (await stat(binary.path)).isFile(),
          `No binary at ${binary.path}`,
        );
      const { manifest, warnings } = await createManifest({
        site: resolve(values.site),
        cid: values.cid,
        native: values.native,
        binaries,
      });
      const out = values.out ?? ".local/release/release-manifest.json";
      await save(out, envelope(manifest));
      for (const warning of warnings) console.warn(`Warning: ${warning}`);
      console.log(
        `Release manifest ${out}: ${manifest.site.count} site files, ${manifest.deployments.length} deployment files, ${manifest.prover ? 1 : 0} browser prover releases, ${manifest.binaries.length} binaries`,
      );
      console.log(
        `Digest to sign: ${signingMessage(manifestDigest(manifest))}`,
      );
      return 0;
    }
    case "digest": {
      assert.ok(values.manifest, "digest needs --manifest FILE");
      const signed: SignedRelease = await readJson(values.manifest);
      console.log(signingMessage(manifestDigest(signed.manifest)));
      return 0;
    }
    case "check-policy": {
      assert.ok(values.policy, "check-policy needs --policy FILE");
      checkPolicy(await readJson(values.policy));
      console.log("Release signer policy verifies.");
      return 0;
    }
    case "sign":
    case "attach": {
      assert.ok(
        values.manifest && values.signer,
        `${command} needs --manifest FILE --signer ID`,
      );
      const signed: SignedRelease = await readJson(values.manifest);
      assert.equal(
        manifestDigest(signed.manifest),
        signed.digest,
        "The manifest changed after it was made",
      );
      const signature: Signature =
        command === "sign"
          ? {
              signer: values.signer,
              scheme: "ed25519",
              signature: signEd25519(
                signed.digest,
                await readFile(resolve(values.key ?? ""), "utf8"),
              ),
            }
          : {
              signer: values.signer,
              scheme: values.scheme ?? "",
              signature: values.signature ?? "",
            };
      assert.ok(
        Object.hasOwn(SCHEMES, signature.scheme),
        `Unknown scheme ${signature.scheme}`,
      );
      assert.ok(signature.signature, "attach needs --signature");
      signed.signatures = [
        ...(signed.signatures ?? []).filter(
          (item) => item.signer !== signature.signer,
        ),
        signature,
      ];
      await save(values.manifest, signed);
      console.log(
        `${signed.signatures.length} signatures on ${values.manifest}`,
      );
      return 0;
    }
    case "verify": {
      assert.ok(values.manifest, "verify needs --manifest FILE");
      const signed: SignedRelease = await readJson(values.manifest);
      const result = await verifyRelease(signed, {
        site: values.site ? resolve(values.site) : undefined,
        native: values.native,
        installed: values.installed,
        binaries,
        policy: values.policy ? await readJson(values.policy) : undefined,
      });
      for (const note of result.notes) console.log(`note: ${note}`);
      for (const problem of result.problems) console.log(`FAIL: ${problem}`);
      if (result.signatures)
        console.log(
          `Signed by: ${result.signatures.valid.join(", ") || "nobody"}`,
        );
      if (values.installed && !result.problems.length) {
        console.log(
          "Installed executables match release " +
            signed.digest +
            " at " +
            signed.manifest.commit,
        );
        for (const b of signed.manifest.binaries)
          console.log(b.sha256 + "  " + b.name);
      }
      console.log(
        result.problems.length
          ? "The release does not verify."
          : "The release verifies.",
      );
      return result.problems.length ? 1 : 0;
    }
    default:
      console.error(
        "Usage: manifest.ts create|verify|digest|check-policy|sign|attach [options] (see the file header)",
      );
      return 2;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.filename)
)
  process.exitCode = await main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    return 2;
  });
