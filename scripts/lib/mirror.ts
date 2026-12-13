import { execFileSync } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { FRONTEND_SECURITY_HEADERS } from "./frontend-policy.ts";

// The web build deliberately ships only these hidden files.
const publicMetadata = new Set([
  ".well-known/security.txt",
  ".well-known/seal-build-inputs.json",
  ".vite/manifest.json",
]);

/** Kubo's --hidden includes all dotfiles. Only the public build metadata belongs in a site.
 * Reject links, special files and unexpected hidden entries before copying or hashing it. */
export async function siteFiles(directory: string): Promise<string[]> {
  if (!(await lstat(directory)).isDirectory())
    throw new Error("Expected a site directory");
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const files: string[] = [];
  for (const entry of entries) {
    const path = relative(
      directory,
      join(entry.parentPath, entry.name),
    ).replaceAll("\\", "/");
    if (/[\r\n\\]/.test(entry.name))
      throw new Error("Unexpected site filename");
    const parts = path.split("/");
    if (parts.length > 32) throw new Error("Site tree is too deep");
    if (parts.some((part) => part.startsWith("."))) {
      const allowed = entry.isDirectory()
        ? path === ".well-known" || path === ".vite"
        : publicMetadata.has(path);
      if (!allowed) throw new Error("Unexpected hidden site entry");
    }
    if (entry.isFile()) files.push(path);
    else if (!entry.isDirectory()) throw new Error("Unexpected site entry");
  }
  return files.sort();
}

/** Compute the CID over every file in a checked site without pinning it.
 * Kubo is optional when building a release offline. */
export function siteCid(site: string): string | null {
  try {
    return execFileSync(
      "ipfs",
      ["add", "-r", "-Q", "--hidden", "--only-hash", "--cid-version=1", site],
      { stdio: ["ignore", "pipe", "ignore"] },
    )
      .toString()
      .trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface Rewrite {
  source: string;
  destination: string;
}

/** The CSPs the web build wrote to `security-headers.json`. */
export interface BuildPolicy {
  document: string;
  proofWorker: string;
}

/** Hosted paths the app serves from `index.html`, read from the Vercel config so mirrors match it. */
export function readRewrites(vercel: { rewrites?: Rewrite[] }): Rewrite[] {
  const rewrites = vercel.rewrites ?? [];
  for (const { source, destination } of rewrites)
    if (!/^\/[a-z0-9/-]*$/.test(source) || !/^\/[a-z0-9.-]+$/.test(destination))
      throw new Error(`Mirrors only support literal rewrites: ${source}`);
  return rewrites;
}

/**
 * Paths that need the proof-worker CSP instead of the document CSP. A directory rule
 * (`/prover/(.*)`) names every file of the site under it: `files` are the site's paths, relative
 * to its root.
 */
export function workerPaths(
  vercel: {
    headers?: { source: string; headers: { key: string; value: string }[] }[];
  },
  files: string[] = [],
): string[] {
  return (vercel.headers ?? [])
    .filter(
      (rule) =>
        rule.source !== "/(.*)" &&
        rule.headers.some((h) => h.key === "Content-Security-Policy"),
    )
    .flatMap((rule) => {
      if (/^\/[a-z0-9.-]+$/.test(rule.source)) return [rule.source];
      const directory = /^\/((?:[a-z0-9-]+\/)+)\(\.\*\)$/.exec(rule.source)?.[1];
      if (!directory)
        throw new Error(`Unsupported header rule: ${rule.source}`);
      const paths = files
        .filter((file) => file.startsWith(directory))
        .sort()
        .map((file) => `/${file}`);
      for (const path of paths)
        if (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.includes(".."))
          throw new Error(`Unsupported worker path: ${path}`);
      return paths;
    });
}

/** IPFS gateways read `_redirects` at the site root (IPIP-0002); status 200 serves without redirecting. */
export function redirectsFile(rewrites: Rewrite[]): string {
  return (
    rewrites.map((r) => `${r.source} ${r.destination} 200`).join("\n") + "\n"
  );
}

/** What `seal-intent-service` needs to serve the site with the hosted app's headers (`mirror.json`). */
export function siteManifest(
  policy: BuildPolicy,
  rewrites: Rewrite[],
  workers: string[],
) {
  return {
    format: "seal-mirror-site",
    version: 1,
    headers: { ...FRONTEND_SECURITY_HEADERS },
    documentPolicy: policy.document,
    workerPolicy: policy.proofWorker,
    workerPaths: workers,
    rewrites,
  };
}

type Deployment = Record<string, unknown>;

/** Whether a JSON file of the web build is a deployment configuration or catalog. */
export function isDeploymentConfig(value: unknown): boolean {
  const config = value as Deployment | null;
  return (
    !!config &&
    typeof config === "object" &&
    (config.kind === "seal-deployments" ||
      (config.version === 1 &&
        typeof config.chainId === "number" &&
        typeof config.pool === "string"))
  );
}

/**
 * A deployment configuration as mirrors serve it. Opened at a relayer's onion
 * address, the app uses that origin as its relayer: the service serves its API
 * there beside the site (`onionRelayerCatalog` in `apps/web/src/config.ts`).
 * Each relayer has its own submission key, so every live deployment that uses
 * a relayer discovers the key from the relayer it calls instead of pinning
 * one. On other hosts, such as IPFS gateways, it keeps the packaged relayer.
 */
export function mirrorDeployments(value: unknown): Record<string, any> {
  const mirror = (config: Deployment): Deployment => {
    if (
      config.local ||
      config.preview ||
      config.relayerTransport !== "private-queue" ||
      typeof config.relayerUrl !== "string"
    )
      return config;
    const { relayerSubmissionKey: _pinned, ...rest } = config;
    return { ...rest, relayerDiscoverKey: true };
  };
  const catalog = value as Deployment;
  if (catalog.kind === "seal-deployments")
    return {
      ...catalog,
      deployments: (catalog.deployments as Deployment[]).map(mirror),
    };
  return mirror(catalog);
}

/** One line per file, sorted by path: the same tree always gives the same list and digest. */
export function checksums(files: { path: string; bytes: Uint8Array }[]): {
  text: string;
  digest: string;
} {
  const text = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(
      (f) => `${createHash("sha256").update(f.bytes).digest("hex")}  ${f.path}`,
    )
    .join("\n")
    .concat("\n");
  return { text, digest: createHash("sha256").update(text).digest("hex") };
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** The bytes of a CIDv1 written in lowercase base32 (`b…`), as `ipfs add --cid-version=1` prints it. */
export function cidBytes(cid: string): Uint8Array {
  if (!/^b[a-z2-7]{49,127}$/.test(cid))
    throw new Error("Expected a CIDv1 in base32, such as bafy…");
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const char of cid.slice(1)) {
    value = ((value << 5) | BASE32.indexOf(char)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  // Version 1, then a codec (dag-pb or raw) and a sha2-256 multihash.
  if (
    bytes[0] !== 1 ||
    ![0x70, 0x55].includes(bytes[1]) ||
    bytes[2] !== 0x12 ||
    bytes[3] !== 0x20 ||
    bytes.length !== 36
  )
    throw new Error("Expected a CIDv1 with a sha2-256 multihash");
  return Uint8Array.from(bytes);
}

/** The CID as an ENS contenthash (EIP-1577): the `ipfs-ns` codec, then the binary CID. */
export function ipfsContenthash(cid: string): string {
  return `0xe301${Buffer.from(cidBytes(cid)).toString("hex")}`;
}

/** The CID an ENS contenthash names, or `undefined` when it names something else. */
export function contenthashCid(contenthash: string): string | undefined {
  const match = /^0xe301([0-9a-f]{72})$/i.exec(contenthash);
  if (!match) return undefined;
  let cid = "b";
  let value = 0;
  let bits = 0;
  for (const byte of Buffer.from(match[1], "hex")) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      cid += BASE32[(value >> bits) & 31];
    }
  }
  if (bits > 0) cid += BASE32[(value << (5 - bits)) & 31];
  return cid;
}
