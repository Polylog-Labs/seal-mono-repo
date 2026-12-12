/** Read-only check. Keep funded staging receipts and mainnet approval separate. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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
async function get(url: string) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, url);
  return Buffer.from(await response.arrayBuffer());
}

const commit = source();
const local = await readFile("config/sepolia/testnet-config.json");
const config = JSON.parse(local.toString());
const journal = await readFile("config/sepolia/deployment-receipts.json");
const pool = config.sealPool.pool.toLowerCase();
assert.equal(config.chainId, 11155111);
assert.equal(config.relayerUrl, relayer);
assert.equal(JSON.parse(journal.toString()).pool.toLowerCase(), pool);
const prover = await checkedStarkProver();
const audit = JSON.parse(
  execFileSync("python3", ["scripts/hash-based/audit-sepolia-runtime.py"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
assert.equal(audit.chain_id, config.chainId);
const configUrl = wallet + "/testnet-config.json";
assert.equal(
  sha256(await get(configUrl)),
  sha256(local),
  "Hosted wallet configuration changed",
);
const version = starkProverVersion();
const files: Record<string, { bytes: number; sha256: string }> = {};
for (const [name, pin] of Object.entries(prover.files)) {
  const path = `/prover/${version}/${name}`;
  const live = await get(wallet + path);
  files[path] = { bytes: live.length, sha256: sha256(live) };
  assert.deepEqual(files[path], pin, path);
}

const health = JSON.parse((await get(relayer + "/relay/health")).toString());
const info = JSON.parse((await get(relayer + "/relay/info")).toString());
for (const current of [health, info]) {
  assert.equal(String(current.chainId), String(config.chainId));
  assert.equal(current.pool.toLowerCase(), pool);
}
assert.equal(health.ok, true);
assert.equal(health.signingPaused, false);
assert.equal(info.batch.slots, 16);
for (const action of ["transfer", "withdraw"])
  assert.ok(info.batch.operations.includes(action));
assert.deepEqual(info.batch.tiers, [4, 8, 16]);
assert.ok(info.batch.windows.length > 0);
assert.equal(source(), commit, "Checkout changed during comparison");
const sameRevision =
  typeof health.commit === "string" &&
  /^[a-f0-9]{7,40}$/.test(health.commit) &&
  commit.startsWith(health.commit);
const { slots, operations, tiers, windows } = info.batch;
console.log(
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      commit,
      pool,
      journalSha256: sha256(journal),
      configUrl,
      configSha256: sha256(local),
      files,
      relayer,
      health: {
        status: 200,
        ok: health.ok,
        commit: health.commit,
        sameRevision,
        signingPaused: health.signingPaused,
        mode: health.mode,
        head: health.head.number,
      },
      info: { status: 200, batch: { slots, operations, tiers, windows } },
      audit,
    },
    null,
    2,
  ),
);
if (!sameRevision) {
  console.error(
    "The relayer reports a different or unknown source revision. Repeat on the approved build.",
  );
  process.exitCode = 1;
}
