/** Read-only check. Keep funded staging receipts and mainnet approval separate. */
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  BATCH_TIERS,
  RELAY_BATCH_OPERATIONS,
  readRelayBatchInfo,
} from "@seal-pool/sdk/stark";
import { checkedStarkProver } from "../build/release-stark-prover.ts";
import { starkProverVersion } from "../build/stark-prover-version.ts";

const wallet = "https://app.sealpool.app";
const relayer = "https://intent.sealpool.app";

function source() {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  assert.equal(
    git("status", "--porcelain"),
    "",
    "Check a clean release checkout",
  );
  return git("rev-parse", "HEAD");
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function check(
  url: string,
  inspect: (body: Buffer) => { matched: boolean },
  request = fetch,
) {
  let status: number | null = null;
  try {
    const response = await request(url, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    status = response.status;
    if (status !== 200) return { url, status, matched: false };
    return {
      url,
      status,
      ...inspect(Buffer.from(await response.arrayBuffer())),
    };
  } catch {
    // Do not include error bodies, RPC credentials or unsolicited fields in a release report.
    return {
      url,
      status,
      matched: false,
      error: status ? "invalid response" : "unavailable",
    };
  }
}

export async function checkRelay(
  commit: string,
  pool: string,
  factory: string,
  request = fetch,
) {
  const target = (chainId: unknown, address: unknown) =>
    (chainId === 11155111 || chainId === "11155111") &&
    typeof address === "string" &&
    address.toLowerCase() === pool;
  const [health, info] = await Promise.all([
    check(
      relayer + "/relay/health",
      (body) => {
        const data = JSON.parse(body.toString());
        const revision =
          typeof data.commit === "string" &&
          /^[a-f0-9]{7,40}$/.test(data.commit)
            ? data.commit
            : null;
        // Keep older labels in the report, but require the full checkout ID to pass.
        const sameRevision = revision?.length === 40 && revision === commit;
        const sameDeployment = target(data.chainId, data.pool);
        const serving = data.ok === true && data.signingPaused === false;
        return {
          revision,
          sameRevision,
          sameDeployment,
          serving,
          matched: sameRevision && sameDeployment && serving,
        };
      },
      request,
    ),
    check(
      relayer + "/relay/info",
      (body) => {
        const data = JSON.parse(body.toString());
        const batch = readRelayBatchInfo(data.batch);
        const sameDeployment = target(data.chainId, data.pool);
        const sameFactory =
          typeof data.depositAddresses?.factory === "string" &&
          data.depositAddresses.factory.toLowerCase() === factory.toLowerCase();
        // The wallet accepts a subset of tiers and operations. Staging must offer them all.
        const supported =
          batch?.slots === 16 &&
          batch.tiers.length === BATCH_TIERS.length &&
          RELAY_BATCH_OPERATIONS.every((op) => batch.operations.includes(op));
        return {
          sameDeployment,
          sameFactory,
          batch: supported ? batch : null,
          matched: sameDeployment && sameFactory && supported,
        };
      },
      request,
    ),
  ]);
  return { health, info };
}

export function matchesDefaultProver(
  audit: {
    profile?: string;
    environment?: string;
    finalized?: boolean;
    pool?: string;
    input_sha256?: Record<string, string>;
  },
  pool: string,
  inputs: Record<string, Buffer>,
) {
  return (
    audit.profile === "default" &&
    audit.environment === "sepolia" &&
    audit.finalized === true &&
    audit.pool?.toLowerCase() === pool.toLowerCase() &&
    [
      "testnet-config.json",
      "deployment-receipts.json",
      "relayer-pins.json",
    ].every(
      (name) =>
        inputs[name] && audit.input_sha256?.[name] === sha256(inputs[name]),
    )
  );
}

async function main() {
  parseArgs({ options: {} });
  const commit = source();
  const local = await readFile("config/sepolia/testnet-config.json");
  const config = JSON.parse(local.toString());
  const journal = await readFile("config/sepolia/deployment-receipts.json");
  const pins = await readFile("config/sepolia/relayer-pins.json");
  const pool = config.sealPool.pool.toLowerCase();
  assert.equal(config.chainId, 11155111);
  assert.equal(config.relayerUrl, relayer);
  assert.equal(JSON.parse(journal.toString()).pool.toLowerCase(), pool);
  const prover = await checkedStarkProver();
  const result = spawnSync(
    "python3",
    ["-B", "scripts/hash-based/audit-sepolia-runtime.py"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  if (result.error) throw result.error;
  const audit = result.stdout ? JSON.parse(result.stdout) : null;
  const chainMatched =
    result.status === 0 &&
    audit?.chain_id === config.chainId &&
    matchesDefaultProver(audit, pool, {
      "testnet-config.json": local,
      "deployment-receipts.json": journal,
      "relayer-pins.json": pins,
    });
  const verify = (path: string, expected: { bytes: number; sha256: string }) =>
    check(wallet + path, (file) => {
      const hash = sha256(file);
      return {
        bytes: file.length,
        sha256: hash,
        matched: file.length === expected.bytes && hash === expected.sha256,
      };
    });
  const hosted = await verify("/testnet-config.json", {
    bytes: local.length,
    sha256: sha256(local),
  });
  const version = starkProverVersion();
  const files = [];
  for (const [name, pin] of Object.entries(prover.files)) {
    files.push(await verify(`/prover/${version}/${name}`, pin));
  }
  const { health, info } = await checkRelay(
    commit,
    pool,
    config.sealPool.depositAddressFactory,
  );
  assert.equal(source(), commit, "Checkout changed during comparison");
  const failed = [hosted, ...files, health, info]
    .filter((check) => !check.matched)
    .map((check) => check.url);
  if (!chainMatched) failed.push("Sepolia chain comparison");
  console.log(
    JSON.stringify(
      {
        ...audit,
        source: commit,
        checkedAt: new Date().toISOString(),
        pool,
        journalSha256: sha256(journal),
        configSha256: sha256(local),
        failed,
        hosted,
        files,
        health,
        info,
      },
      null,
      2,
    ),
  );
  if (failed.length) {
    console.error(
      "Mismatched or unavailable release inputs",
      failed.join(", "),
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  await main();
