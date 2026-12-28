import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { sha256Hex } from "../../lib/deploy-plan.ts";
import { walletBuildRecord } from "../../lib/wallet-inputs.ts";
import { checkEthereumWallet } from "../../release/ethereum-wallet.ts";
import {
  checkAppleBinary,
  checkAppleExecutable,
  checkAppleWallet,
  type AppleBuild,
} from "../../release/apple-wallet.ts";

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

async function fixture(t: TestContext, nodeVersion = node, sepolia?: string) {
  const root = await mkdtemp(join(tmpdir(), "seal-ethereum-wallet-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "source");
  const network = sepolia ? "sepolia" : "ethereum";
  const filename = sepolia ? "testnet-config.json" : config;
  const inputs = {
    "config/npm/package-lock.json": "lock",
    "config/node-version": nodeVersion + "\n",
    [sepolia ? "apps/web/vercel.json" : "apps/web/vercel.ethereum.json"]:
      "policy",
    "releases/prover/seal-wasm/manifest.json": "pins",
    [`config/${network}/${filename}`]: sepolia ?? hosted,
    [`config/${network}/relayer-pins.json`]: "relayer",
    [`config/${network}/deployment-receipts.json`]: "receipts",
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
    target: sepolia ? "testnet" : "mainnet",
    configUrl: "/" + filename,
    commit,
    sourceTree: git("rev-parse", "HEAD^{tree}"),
    sourceModified: false,
    node: "v" + nodeVersion,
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
      { node: nodeVersion, nodeUsed: nodeVersion },
    );
  }
  return { record, check, repository, site };
}

test("Apple releases require the app shell, exact packaged inputs and a clean mainnet build", async (t) => {
  const { repository, site, record } = await fixture(t, process.versions.node);
  await writeFile(join(site, config), hosted);
  const entry = "<html>bundled wallet</html>";
  await writeFile(join(site, "index.html"), entry);
  const app = { ...record, shell: "app", entry: sha256Hex(entry) };
  const bytes = Buffer.from(JSON.stringify(app));
  const check = async (
    changes = {},
    packaged?: Buffer,
    mode: AppleBuild = "mainnet",
  ) => {
    const file = Buffer.from(JSON.stringify({ ...app, ...changes }));
    await writeFile(join(site, walletBuildRecord), file);
    return checkAppleWallet(repository, site, packaged ?? file, mode);
  };
  await check();
  await assert.rejects(
    check({}, undefined, "sepolia"),
    /Expected a Sepolia release/,
  );
  const marker = "seal-app-record:" + sha256Hex(bytes);
  const library = Buffer.from(marker + ":standard");
  checkAppleExecutable(library, bytes);
  assert.throws(
    () => checkAppleExecutable(Buffer.from(marker + ":smoke"), bytes),
    /smoke test script/,
  );
  assert.throws(
    () => checkAppleExecutable(library, Buffer.from("other")),
    /different UI build/,
  );
  await assert.rejects(check({ entry: sha256Hex("stale") }), /App entry/);
  await assert.rejects(check({ shell: "web" }), /native app UI/);
  await assert.rejects(check({ depositScreening: true }), /hosted screening/);
  await assert.rejects(check({ sourceModified: true }), /Uncommitted/);
  await assert.rejects(
    check({ commit: "0".repeat(40) }),
    /Wrong wallet commit/,
  );
  await assert.rejects(
    check({ target: "testnet" }),
    /Expected a mainnet build/,
  );
  await assert.rejects(check({ version: 2 }, bytes), /build records differ/);
  await writeFile(join(site, config), "changed");
  await assert.rejects(check(), /Wrong app configuration/);
  await writeFile(join(site, "testnet-config.json"), "test deployment");
  await check(
    {
      target: "testnet",
      configUrl: "/testnet-config.json",
      sourceModified: true,
      files: {
        "config/sepolia/testnet-config.json": sha256Hex("test deployment"),
      },
    },
    undefined,
    "development",
  );
});

test("an explicit iOS Sepolia release is pinned to the clean testnet checkout", async (t) => {
  const deployment = JSON.stringify({ ...catalog, chainId: 11155111 });
  const { repository, site, record } = await fixture(
    t,
    process.versions.node,
    deployment,
  );
  const entry = "<html>Sepolia</html>";
  await writeFile(join(site, "index.html"), entry);
  const file = join(site, "testnet-config.json");
  await writeFile(file, deployment);
  const app = {
    ...record,
    shell: "app",
    entry: sha256Hex(entry),
    appDistribution: true,
  };
  const check = async (changes = {}, mode: AppleBuild = "sepolia") => {
    const bytes = Buffer.from(JSON.stringify({ ...app, ...changes }));
    await writeFile(join(site, walletBuildRecord), bytes);
    return checkAppleWallet(repository, site, bytes, mode);
  };
  const build = await check();
  assert.equal(build.target, "testnet");
  assert.equal(build.commit, record.commit);
  await assert.rejects(check({}, "mainnet"), /Expected a mainnet build/);
  await assert.rejects(
    check({ appDistribution: undefined }),
    /--app-distribution/,
  );
  await assert.rejects(check({ sourceModified: true }), /Uncommitted/);
  await assert.rejects(
    check({ commit: "a".repeat(40) }),
    /Wrong wallet commit/,
  );
  await assert.rejects(check({ node: "v1" }), /Wrong wallet Node/);
  await assert.rejects(
    check({
      files: {
        ...record.files,
        "config/sepolia/relayer-pins.json": sha256Hex("unexpected"),
      },
    }),
    /Wallet inputs/,
  );
  for (const [changes, reason] of [
    [{ chainId: 1 }, /Expected Ethereum Sepolia/],
    [{ local: true }, /local network/],
    [{ fork: {} }, /live Sepolia/],
    [{ preview: true }, /live Sepolia/],
    [{ relayerUrl: "https://stale.example" }, /Wallet inputs/],
  ] as const) {
    const edited = JSON.stringify({ ...JSON.parse(deployment), ...changes });
    await writeFile(file, edited);
    await assert.rejects(
      check({
        files: {
          ...record.files,
          "config/sepolia/testnet-config.json": sha256Hex(edited),
        },
      }),
      reason,
    );
  }
  await writeFile(file, deployment);
  const bytes = Buffer.from(JSON.stringify(app));
  const marker = "seal-app-record:" + sha256Hex(bytes);
  const smoke = Buffer.from(marker + ":smoke");
  checkAppleExecutable(smoke, bytes);
  assert.throws(
    () => checkAppleExecutable(smoke, bytes, true),
    /smoke test script/,
  );
  checkAppleExecutable(Buffer.from(marker + ":standard"), bytes, true);
  await writeFile(
    join(repository, "config/sepolia/deployment-receipts.json"),
    "changed",
  );
  await assert.rejects(check(), /clean release checkout/);
});

test(
  "a universal Mac app must ship the same wallet and minimum OS on both architectures",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "seal-universal-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const record = Buffer.from('{"target":"mainnet"}');
    const stamp = sha256Hex(record);
    const universal = join(dir, "universal");
    function compile(arch: string, digest = stamp, minimum = "13.0") {
      execFileSync(
        "xcrun",
        [
          "clang",
          "-arch",
          arch,
          "-mmacosx-version-min=" + minimum,
          "-x",
          "c",
          "-c",
          "-",
          "-o",
          arch,
        ],
        {
          cwd: dir,
          input: `const char build[] = "seal-app-record:${digest}:standard";`,
        },
      );
    }
    async function check() {
      execFileSync(
        "lipo",
        ["-create", "arm64", "x86_64", "-output", universal],
        {
          cwd: dir,
        },
      );
      await checkAppleBinary(universal, "MACOS", "13.0", record);
    }
    compile("x86_64");
    compile("arm64");
    await check();
    await assert.rejects(
      checkAppleBinary(universal, "IOS", "13.0", record),
      /Wrong Apple platform/,
    );
    compile("x86_64", sha256Hex("stale"));
    await assert.rejects(check(), /different UI build/);
    compile("x86_64");
    compile("arm64", stamp, "14.0");
    await assert.rejects(check(), /Minimum OS differs/);
  },
);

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
