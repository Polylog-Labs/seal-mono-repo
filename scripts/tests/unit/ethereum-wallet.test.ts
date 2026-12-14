import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { sha256Hex } from "../../lib/deploy-plan.ts";
import { walletBuildRecord } from "../../lib/wallet-inputs.ts";
import { checkEthereumWallet } from "../../release/ethereum-wallet.ts";

const node = "22.23.5";
const config = "mainnet-config.json";
const catalog = {
  version: 1,
  chainId: 1,
  local: false,
  relayerTransport: "private-queue",
  relayerUrl: "https://relayer.example.org",
};
const hosted = JSON.stringify({ ...catalog, relayerSubmissionKey: "pinned" });
const mirror =
  JSON.stringify({ ...catalog, relayerDiscoverKey: true }, null, 2) + "\n";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "seal-ethereum-wallet-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "source");
  const inputs = {
    "config/npm/package-lock.json": "lock",
    "config/node-version": node + "\n",
    "apps/web/vercel.json": "policy",
    "releases/prover/seal-wasm/manifest.json": "pins",
    "config/ethereum/mainnet-config.json": hosted,
    "config/ethereum/relayer-pins.json": "relayer",
    "config/ethereum/deployment-receipts.json": "receipts",
  };
  for (const [path, bytes] of Object.entries(inputs)) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), bytes);
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repository,
      encoding: "utf8",
      env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-q", "--object-format=sha1");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-qm",
    "inputs",
  );
  const commit = git("rev-parse", "HEAD");
  const site = join(root, "site");
  const path = join(site, walletBuildRecord);
  await mkdir(dirname(path), { recursive: true });
  const record = {
    version: 1,
    target: "mainnet",
    configUrl: "/" + config,
    commit,
    sourceTree: git("rev-parse", "HEAD^{tree}"),
    sourceModified: false,
    node: "v" + node,
    depositScreening: false,
    files: Object.fromEntries(
      Object.entries(inputs).map(([name, bytes]) => [name, sha256Hex(bytes)]),
    ),
  };
  async function check(changes = {}, inventory = {}, revision = commit) {
    const bytes = JSON.stringify({ ...record, ...changes });
    await writeFile(path, bytes);
    await checkEthereumWallet(
      repository,
      site,
      {
        [walletBuildRecord]: sha256Hex(bytes),
        [config]: sha256Hex(hosted),
        ...inventory,
      },
      revision,
      { node, nodeUsed: node },
    );
  }
  return { record, check, repository };
}

test("a hosted or mirror release binds the exact Ethereum config and supports either screening choice", async (t) => {
  const { check } = await fixture(t);
  const mirrored = {
    "mirror.json": sha256Hex("{}"),
    [config]: sha256Hex(mirror),
  };
  for (const depositScreening of [true, false]) {
    await check({ depositScreening });
    await check({ depositScreening }, mirrored);
  }
  await assert.rejects(
    check({}, { [config]: sha256Hex(mirror) }),
    /Wallet config/,
  );
  await assert.rejects(
    check({}, { ...mirrored, [config]: sha256Hex(hosted) }),
    /Wallet config/,
  );
  await assert.rejects(
    check(
      {},
      {
        ...mirrored,
        [config]: sha256Hex(mirror.replace("relayer.example", "other.example")),
      },
    ),
    /Wallet config/,
  );
});

test("a stale, edited or incomplete site cannot inherit a clean Ethereum release commit", async (t) => {
  const { record, check, repository } = await fixture(t);
  const wrong = "1".repeat(40);
  for (const [changes, reason] of [
    [{ version: 0 }, /build version/],
    [{ target: "testnet" }, /wallet target/],
    [{ configUrl: "/preview-config.json" }, /wallet URL/],
    [{ commit: wrong }, /wallet commit/],
    [{ sourceTree: wrong }, /wallet tree/],
    [{ sourceModified: true }, /Uncommitted/],
    [{ depositScreening: "false" }, /screening/],
    [{ node: "v22.0.0" }, /Node version/],
    [{ files: {} }, /Wallet inputs/],
  ] as const)
    await assert.rejects(check(changes), reason);
  for (const key of Object.keys(record.files)) {
    const files = { ...record.files, [key]: sha256Hex("changed") };
    await assert.rejects(check({ files }), /Wallet inputs/);
  }
  await assert.rejects(
    check({}, { [walletBuildRecord]: undefined }),
    /Missing Ethereum/,
  );
  await assert.rejects(
    check({}, { [walletBuildRecord]: sha256Hex("stale") }),
    /record changed/,
  );
  await assert.rejects(check({}, {}, wrong), /Check out/);
  await writeFile(
    join(repository, "config/ethereum/relayer-pins.json"),
    "changed",
  );
  await assert.rejects(check(), /clean release checkout/);
});
