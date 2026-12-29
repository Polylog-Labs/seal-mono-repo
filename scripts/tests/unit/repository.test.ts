import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { measuredGasDigest } from "../../lib/measured-gas-sources.ts";
import type { MixedBatch } from "../integration/ethereum-mixed-batches.ts";
import { pages, unpublished } from "../../../docs/pages.ts";
const root = fileURLToPath(new URL("../../../", import.meta.url));

test("release tags identify the exact commit and VERSION bytes", async (t) => {
  const checkout = await mkdtemp(resolve(tmpdir(), "seal-release-tag-"));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  const script = "scripts/release/version.ts";
  await mkdir(resolve(checkout, "scripts/release"), { recursive: true });
  await copyFile(resolve(root, script), resolve(checkout, script));
  const versionFile = resolve(checkout, "VERSION");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Release Test",
        "-c",
        "user.email=test@localhost",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "tag.gpgSign=false",
        ...args,
      ],
      { cwd: checkout, stdio: "pipe" },
    );
  const verify = () =>
    spawnSync(
      process.execPath,
      ["--experimental-strip-types", script, "--verify-tag"],
      { cwd: checkout },
    ).status;
  const tag = "v0.1.0-rc";
  git("init", "-q");
  await writeFile(versionFile, "0.1.0-rc\n");
  git("add", "VERSION");
  git("commit", "-qm", "candidate");
  git("tag", tag);
  assert.notEqual(verify(), 0);
  git("tag", "-d", tag);
  git("tag", "-a", tag, "-m", "candidate");
  assert.equal(verify(), 0);
  git("commit", "--allow-empty", "-qm", "next");
  assert.notEqual(verify(), 0);
  await writeFile(versionFile, "0.1.0-rc \n");
  git("commit", "-qam", "invalid trailing space");
  git("tag", "-d", tag);
  git("tag", "-a", tag, "-m", "malformed version");
  await writeFile(versionFile, "0.1.0-rc\n");
  assert.notEqual(verify(), 0);
});

test("the pinned browser prover matches its release manifest and sources", () => {
  execFileSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "scripts/build/release-stark-prover.ts",
      "--check",
    ],
    { cwd: root },
  );
});

test("repository-owned modules use TypeScript instead of mjs", () => {
  const modules = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "*.mjs",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter((path) => path && existsSync(resolve(root, path)));
  assert.deepEqual(
    modules,
    [],
    "Use .ts for repository-owned modules; see README.md",
  );
});

test("repository documentation links resolve to maintained files", () => {
  const documents = execFileSync(
    "git",
    ["ls-files", "--cached", "-z", "*.md"],
    {
      cwd: root,
      encoding: "utf8",
    },
  )
    .split("\0")
    .filter(Boolean);
  for (const document of documents) {
    const path = resolve(root, document);
    if (!existsSync(path)) continue; // A staged deletion during local cleanup.
    const source = readFileSync(path, "utf8");
    for (const [, link] of source.matchAll(/\]\(([^\s)]+)/g)) {
      if (/^(?:[a-z][a-z\d+.-]*:|#|\/)/i.test(link)) continue;
      const target = link.split(/[?#]/)[0];
      assert.ok(
        existsSync(resolve(dirname(path), target)),
        `${document}: ${link}`,
      );
    }
  }
});

test("public docs navigation contains only maintained reader pages", () => {
  assert.equal(new Set(pages.map((page) => page.id)).size, pages.length);
  for (const page of pages)
    assert.ok(
      existsSync(resolve(root, "docs", page.source)),
      `Missing public guide ${page.id}`,
    );
  // Operator documents live under the Operate tab, never among the reader's guides.
  for (const internal of [
    "MAINNET_RELEASE",
    "SEPOLIA_SANDBOX",
    "SIMPLE_RELAYER",
  ])
    assert.equal(
      pages.find((page) => page.id === internal)?.tab,
      "operate",
      `${internal} is an operator document`,
    );
  // Some operator documents stay in the repository only.
  for (const source of unpublished) {
    assert.ok(existsSync(resolve(root, "docs", source)), source);
    assert.ok(
      !pages.some((page) => page.source === source),
      `${source} is not published`,
    );
  }
});

test("the launch freeze covers the lockfile, toolchain and deployment profiles, not the scripts", async (t) => {
  const lines = readFileSync(
    resolve(root, "scripts/just/operations.just"),
    "utf8",
  ).split("\n");
  const start = lines.indexOf("check-launch-freeze:") + 1;
  assert.ok(start > 0, "Missing check-launch-freeze recipe");
  const end = lines.findIndex(
    (line, i) => i >= start && !line.startsWith("    "),
  );
  const body = lines.slice(start, end).map((line) => line.slice(4));
  const checkout = await mkdtemp(resolve(tmpdir(), "seal-launch-freeze-"));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  const repository = resolve(checkout, "repository");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Freeze Test",
        "-c",
        "user.email=test@localhost",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd: repository, encoding: "utf8", stdio: "pipe" },
    ).trim();
  const contracts = "seal-pool/packages/contracts";
  const frozen = [
    "config/npm/package-lock.json",
    "config/production-toolchain.json",
    `${contracts}/deployments/profiles/ethereum.json`,
    `${contracts}/deployments/profiles/base.json`,
    `${contracts}/src/SealPool.sol`,
  ];
  const open = [
    "scripts/deploy/production.ts",
    "scripts/release/ethereum-candidate.ts",
  ];
  for (const path of [...frozen, ...open]) {
    await mkdir(dirname(resolve(repository, path)), { recursive: true });
    await writeFile(resolve(repository, path), "reviewed\n");
  }
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "reviewed launch inputs");
  const script = resolve(checkout, "check-launch-freeze.sh");
  await writeFile(
    script,
    body
      .join("\n")
      .replace(
        /^source_commit=.*$/m,
        `source_commit=${git("rev-parse", "HEAD")}`,
      ),
  );
  const check = () =>
    spawnSync("sh", [script], { cwd: repository, encoding: "utf8" }).status;
  assert.equal(check(), 0);
  for (const path of frozen) {
    await writeFile(resolve(repository, path), "changed\n");
    assert.notEqual(check(), 0, `${path} is frozen`);
    git("checkout", "--", path);
  }
  for (const path of open)
    await writeFile(resolve(repository, path), "changed\n");
  assert.equal(check(), 0, "Deployment scripts stay outside the freeze");
});

test("the deployment guides keep reports in the run directory so the checkout stays clean", () => {
  const stray: string[] = [];
  for (const guide of [
    "docs/operations/MAINNET_RELEASE.md",
    "docs/operations/MAINNET_REHEARSALS.md",
    "scripts/deploy/README.md",
  ]) {
    const text = readFileSync(resolve(root, guide), "utf8");
    for (const [, block] of text.matchAll(/```(?:sh|bash)\n([\s\S]*?)```/g))
      for (const [, path] of block.matchAll(/(?:^|[\s>'"=])([\w.-]+\.json)\b/g))
        stray.push(`${guide}: ${path}`);
  }
  assert.deepEqual(
    stray,
    [],
    "Write reports under the run directory. --broadcast requires a clean checkout.",
  );
});

test("published SDK vectors match the Rust interoperability fixtures", () => {
  assert.deepEqual(
    readFileSync(resolve(root, "docs/public/spec/seal-vectors.json")),
    readFileSync(resolve(root, "crates/seal-core/testdata/sdk-vectors.json")),
  );
});

test("X-Wing format vectors match their generator", () => {
  // It also checks the draft's own vectors and that every rejection case is rejected.
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/spec/xwing-vectors.ts"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("the web build loads in a fresh checkout before the SDK is built", () => {
  // Hosted builds (Vercel) run build-web.ts right after `npm ci`, before any
  // SDK dist exists. Its static imports must not reach compiled SDK modules;
  // anything that needs them is imported dynamically after the SDK build.
  const staticImports = (source: string) =>
    [
      ...source.matchAll(
        /^import\s+(?!type\s)(?:[^;]*?\sfrom\s+)?["']([^"']+)["'];?/gm,
      ),
    ].map((match) => match[1]);
  const seen = new Set<string>();
  const sdk: string[] = [];
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of staticImports(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("@seal-pool/sdk"))
        sdk.push(`${file.slice(root.length)} imports ${specifier}`);
      else if (specifier.startsWith("."))
        visit(resolve(dirname(file), specifier));
    }
  };
  visit(resolve(root, "scripts/build/build-web.ts"));
  assert.ok(seen.size > 1, "build-web.ts static imports were not found");
  assert.deepEqual(sdk, []);
});

test("a production build allows only the screening flag and still requires a reviewed deployment", () => {
  const refusal = (env: NodeJS.ProcessEnv) => {
    // No target, so the production target check ends the command before the build starts.
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/build/build-web.ts"],
      {
        cwd: root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, VERCEL_ENV: "production", ...env },
      },
    );
    assert.notEqual(run.status, 0);
    return run.stderr;
  };
  for (const flag of [undefined, "true", "false", "1"]) {
    assert.match(
      refusal({ VITE_DEPOSIT_SCREENING: flag }),
      /A reviewed SealPool deployment is required/,
    );
  }
  for (const key of [
    "VITE_DEPOSIT_SCREENING_URL",
    "VITE_SEAL_RELAYER",
    "SEAL_TESTNET_RUN",
  ]) {
    assert.match(
      refusal({ VITE_DEPOSIT_SCREENING: "true", [key]: "override" }),
      new RegExp(
        "Hosted deployment inputs must come from the repository: " + key,
      ),
    );
  }
});

test("the hosted app builds the reviewed network catalog", () => {
  // The pre-push hook runs this command with VERCEL_ENV=production, which
  // refuses a build that names no target.
  const { buildCommand } = JSON.parse(
    readFileSync(resolve(root, "apps/web/vercel.json"), "utf8"),
  );
  assert.match(
    buildCommand,
    /scripts\/build\/build-web\.ts --target networks$/,
  );
});

test("the UI's gas budgets cover the hash-based pool's measured receipts", () => {
  execFileSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/lib/action-gas.ts", "--check"],
    { cwd: root, stdio: "pipe" },
  );
});

// The mixed and expiry runs used the pre-#142 verifier. Keep them tied to the
// archived source list even as the live pricing catalog gets new receipts.
// This also works in a shallow checkout without fetching the older commit.
function checkArchivedBatchSources(receiptDigest: string) {
  const read = (name: string) =>
    JSON.parse(
      readFileSync(resolve(root, "docs/operations/evidence", name), "utf8"),
    );
  const source = read("ethereum-batch-sources.json");
  const comparison = read("ethereum-batch-natspec.json");
  assert.equal(source.commit, comparison.baselineCommit);
  assert.equal(measuredGasDigest(source.files), source.digest);
  assert.equal(source.digest, receiptDigest);
  const after = { ...source.files };
  for (const { file, beforeSha256, afterSha256 } of comparison.changes) {
    assert.equal(after[file], beforeSha256, file);
    after[file] = afterSha256;
  }
  // The last catalog covered by the NatSpec-only comparison, at c898215.
  assert.equal(
    measuredGasDigest(after),
    "e602ab5603d9cce9afb8ea5a7d2996c55ceff81be85b96f0254a39cfef37d194",
  );
}

test("archived mixed withdrawals reconcile with their prover and quoted gas allowance", () => {
  const json = (file: string) =>
    JSON.parse(readFileSync(resolve(root, file), "utf8"));
  const report = json(
    "docs/operations/evidence/ethereum-mixed-batches-fork.json",
  );
  assert.equal(report.chainId, 31337);
  assert.equal(report.fork.chainId, 1);
  assert.match(report.fork.blockHash, /^0x[0-9a-f]{64}$/);
  checkArchivedBatchSources(report.sourceDigest);
  const recipients = new Set<string>();
  const nullifiers = new Set<string>();
  const transactions = new Set<string>();
  const tiers: number[] = [];
  const checkHash = (hash: string) => {
    assert.match(hash, /^0x[0-9a-f]{64}$/);
    assert.ok(!transactions.has(hash));
    transactions.add(hash);
  };
  for (const batch of report.batches as MixedBatch[]) {
    tiers.push(batch.tier);
    checkHash(batch.rootCommit.hash);
    assert.match(batch.digest, /^0x[0-9a-f]{64}$/);
    assert.deepEqual(
      batch.transactions.map((tx) => tx.method),
      [
        "authenticateCompact(inputs)",
        "authenticateCompact(fri)",
        "certify",
        "settle",
      ],
    );
    let used = 0;
    for (const tx of batch.transactions) {
      assert.ok(tx.gas > 0 && tx.gas <= 16_777_216);
      assert.ok(tx.signedBytes > tx.calldataBytes && tx.calldataBytes > 0);
      checkHash(tx.hash);
      assert.match(tx.blockHash, /^0x[0-9a-f]{64}$/);
      assert.ok(tx.block > report.fork.blockNumber);
      assert.ok(tx.signedBytes <= 128 * 1024);
      used += tx.gas;
    }
    assert.equal(batch.gas, used);
    assert.equal(batch.actions.length, batch.tier);
    let reserved = 0;
    const reserves: string[] = [];
    for (const action of batch.actions) {
      if (action.mode === "aave") reserves.push(action.symbol);
      else assert.equal(action.mode, "idle");
      checkHash(action.deposit);
      assert.equal(
        BigInt(action.received) + BigInt(action.fee),
        BigInt(action.assets),
      );
      assert.ok(BigInt(action.received) > 0n && BigInt(action.fee) > 0n);
      assert.ok(!recipients.has(action.recipient));
      recipients.add(action.recipient);
      assert.equal(action.nullifiers.length, 2);
      for (const nf of action.nullifiers) {
        assert.match(nf, /^0x[0-9a-f]{64}$/);
        assert.ok(!nullifiers.has(nf));
        nullifiers.add(nf);
      }
      assert.ok(Number.isSafeInteger(action.quotedGas) && action.quotedGas > 0);
      reserved += action.quotedGas;
    }
    assert.deepEqual(
      reserves.sort(),
      batch.tier === 4 ? ["ETH", "USDC"] : ["USDC", "USDT"],
    );
    assert.equal(batch.quotedGas, reserved);
    assert.ok(
      batch.rootCommit.gas > 0 && used + batch.rootCommit.gas <= reserved,
    );
  }
  assert.deepEqual(tiers, [4, 8, 16]);
});

test("the archived expired slot kept its funds and paid no executor fee", () => {
  const json = (file: string) =>
    JSON.parse(readFileSync(resolve(root, file), "utf8"));
  const report = json(
    "docs/operations/evidence/ethereum-batch-expiry-fork.json",
  );
  assert.equal(report.chainId, 31337);
  assert.equal(report.fork.chainId, 1);
  checkArchivedBatchSources(report.sourceDigest);
  const hash = /^0x[0-9a-f]{64}$/;
  assert.match(report.fork.blockHash, hash);
  assert.equal(report.batches.length, 1);
  const batch: MixedBatch = report.batches[0];
  assert.equal(batch.tier, 4);
  assert.match(batch.digest, hash);
  assert.equal(batch.actions.length, 4);
  const nullifiers = batch.actions.flatMap((a) => a.nullifiers);
  assert.equal(nullifiers.length, 8);
  assert.equal(new Set(nullifiers).size, 8);
  for (const nf of nullifiers) assert.match(nf, hash);
  const check = batch.expiryCheck;
  assert.ok(check);
  const { reverted, atExpiry, afterExpiry, certification, slots } = check;
  assert.match(check.calldataHash, hash);
  assert.equal(reverted.status, 0);
  assert.equal(reverted.reason, "InvalidProof");
  assert.ok(reverted.gas > 0);
  assert.deepEqual(reverted.before, reverted.after);
  assert.equal(certification.length, 3);
  assert.equal(new Set(certification.map((tx) => tx.hash)).size, 3);
  for (const tx of certification) {
    assert.ok(tx.gas > 0 && tx.gas <= 16_777_216);
    assert.match(tx.hash, hash);
    assert.match(tx.calldataHash, hash);
    assert.match(tx.blockHash, hash);
  }
  assert.equal(certification.at(-1)?.blockHash, check.certifiedBlockHash);
  assert.equal(atExpiry.block, certification[2].block + 1);
  assert.equal(atExpiry.block, afterExpiry.block);
  assert.notEqual(atExpiry.blockHash, afterExpiry.blockHash);
  assert.deepEqual(atExpiry.before, reverted.after);
  assert.deepEqual(atExpiry.before, afterExpiry.before);
  assert.equal(slots.length, 4);
  assert.equal(new Set(slots.map((s) => s.recipient)).size, 4);
  const earliest = Math.min(...slots.map((s) => s.expiry));
  assert.equal(slots.filter((s) => s.expiry === earliest).length, 1);
  assert.equal(atExpiry.timestamp, earliest);
  assert.equal(afterExpiry.timestamp, earliest + 1);
  for (const receipt of [atExpiry, afterExpiry]) {
    const { before, after, timestamp } = receipt;
    const skipped = slots.findIndex((slot) => slot.expiry < timestamp);
    assert.equal(receipt.skippedIndex, skipped < 0 ? null : skipped);
    assert.equal(receipt.skipped, skipped < 0 ? 0 : 1);
    assert.equal(receipt.settled, 4 - receipt.skipped);
    assert.ok(receipt.gas > 0 && receipt.gas <= 16_777_216);
    assert.equal(before.withdrawals.length, 4);
    assert.equal(after.withdrawals.length, 4);
    const fees = new Map<string, bigint>();
    for (const [index, slot] of slots.entries()) {
      const action = batch.actions.find((a) => a.recipient === slot.recipient);
      assert.ok(
        action && BigInt(action.fee) > 0n && BigInt(action.shares) > 0n,
      );
      const pre = before.withdrawals[index];
      const post = after.withdrawals[index];
      assert.equal(pre.recipient, slot.recipient);
      assert.equal(post.recipient, slot.recipient);
      assert.equal(pre.positionId, post.positionId);
      assert.deepEqual(pre.spent, [false, false]);
      const paid = index !== skipped;
      assert.deepEqual(post.spent, [paid, paid]);
      assert.equal(
        BigInt(pre.totalShares) - BigInt(post.totalShares),
        paid ? BigInt(action.shares) : 0n,
      );
      if (paid) assert.ok(BigInt(post.balance) > BigInt(pre.balance));
      else assert.deepEqual(post, pre);
      fees.set(
        slot.token,
        (fees.get(slot.token) ?? 0n) + (paid ? BigInt(action.fee) : 0n),
      );
    }
    assert.equal(fees.size, 3);
    for (const [token, due] of fees) {
      assert.equal(
        BigInt(after.executorBalances[token]) -
          BigInt(before.executorBalances[token]),
        due,
      );
    }
  }
});
