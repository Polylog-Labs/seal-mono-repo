import { test } from "node:test";
import { verifyContactRecord } from "../../ops/check-security-contacts.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(root + path, "utf8");
const workflows = readdirSync(root + ".github/workflows")
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => `.github/workflows/${name}`);

test("every workflow Action is pinned to a commit, with its release named", () => {
  assert.ok(workflows.length >= 3);
  for (const path of workflows)
    for (const [, line] of read(path).matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)) {
      if (line.startsWith("./")) continue;
      assert.match(
        line,
        /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/,
        `${path}: ${line}`,
      );
    }
});

test("Node and Rust are pinned once, and every pin agrees", () => {
  const node = read("config/node-version").trim();
  assert.match(node, /^\d+\.\d+\.\d+$/);
  const engines = JSON.parse(read("config/npm/package.json")).engines.node;
  assert.equal(engines, `${node.split(".")[0]}.x`);
  for (const path of workflows) {
    const text = read(path);
    assert.doesNotMatch(
      text,
      /node-version:/,
      `${path}: use node-version-file`,
    );
    if (text.includes("actions/setup-node"))
      assert.match(text, /node-version-file: config\/node-version/, path);
  }

  const rust = read("Makefile").match(/^RELAYER_RUST_VERSION := (\S+)$/m)?.[1];
  assert.match(
    rust ?? "",
    /^\d+\.\d+\.\d+$/,
    "The Makefile pins a Rust release",
  );
  for (const manifest of [
    "intent-service-rs/Cargo.toml",
    "seal-cli/Cargo.toml",
  ])
    assert.equal(
      read(manifest).match(/^rust-version = "(.+)"$/m)?.[1],
      rust,
      manifest,
    );
  for (const path of workflows)
    for (const [, version] of read(path).matchAll(/RUST_TOOLCHAIN: "(.+)"/g))
      assert.equal(version, rust, path);
});

test("the automatic mirror build pins each Node archive to the selected version", () => {
  const version = read("config/node-version").trim();
  const records = read("config/node-sha256").trim().split("\n");
  const platforms = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];
  assert.equal(records.length, platforms.length);
  for (const platform of platforms) {
    const filename = "node-v" + version + "-" + platform + ".tar.gz";
    const pins = records.filter((line) => line.endsWith("  " + filename));
    assert.equal(pins.length, 1, filename);
    assert.match(pins[0].split(" ")[0], /^[0-9a-f]{64}$/);
  }
});

test("Kubo installs only against the SHA-512 pinned in the repository", () => {
  const script = read("intent-service-rs/host-setup.sh");
  for (const platform of [
    "linux-amd64",
    "linux-arm64",
    "darwin-arm64",
    "darwin-amd64",
  ])
    assert.match(
      script,
      new RegExp(`${platform}\\) echo [0-9a-f]{128} ;;`),
      platform,
    );
  assert.doesNotMatch(
    script,
    /\.sha512"/,
    "Never trust a checksum file fetched beside the archive",
  );
});

test("rustup installs only against the SHA-256 pinned in the repository", () => {
  const script = read("intent-service-rs/host-setup.sh");
  for (const target of [
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
    "x86_64-unknown-linux-musl",
    "aarch64-unknown-linux-musl",
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
  ])
    assert.match(
      script,
      new RegExp(`${target}\\) echo [0-9a-f]{64} ;;`),
      target,
    );
  assert.doesNotMatch(
    script,
    /https:\/\/sh\.rustup\.rs/,
    "Never pipe the rustup script into a shell",
  );
  assert.doesNotMatch(
    script,
    /\.sha256"/,
    "Never trust a checksum file fetched beside the download",
  );
});

test("security.txt is served by the landing and the app, unexpired", () => {
  for (const [path, origin] of [
    ["apps/landing/public/.well-known/security.txt", "https://sealpool.app"],
    ["apps/web/public/.well-known/security.txt", "https://app.sealpool.app"],
  ]) {
    const text = read(path);
    assert.match(text, /^Contact: (mailto|https):\S+$/m, path);
    assert.match(
      text,
      new RegExp(`^Canonical: ${origin}/\\.well-known/security\\.txt$`, "m"),
    );
    const expires = Date.parse(text.match(/^Expires: (.+)$/m)?.[1] ?? "");
    assert.ok(expires > Date.now(), `${path} has expired: renew Expires`);
  }
});

test("OSV covers every tracked npm and Cargo lockfile", () => {
  const expected = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--",
      "package-lock.json",
      "Cargo.lock",
      "*/package-lock.json",
      "*/Cargo.lock",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean)
    .sort();
  const workflow = read(".github/workflows/supply-chain.yml");
  const checked = [...workflow.matchAll(/^\s*--lockfile (\S+)/gm)]
    .map(([, path]) => path)
    .sort();
  assert.ok(expected.includes("config/npm/package-lock.json"));
  assert.ok(expected.includes("clients/memo/package-lock.json"));
  assert.deepEqual(checked, expected);
});

test("deny.toml and osv-scanner.toml accept the same Rust advisories", () => {
  const deny = new Set(
    [...read("config/deny.toml").matchAll(/\{ id = "(RUSTSEC-[\d-]+)"/g)].map(
      (m) => m[1],
    ),
  );
  const osv = new Set(
    [
      ...read("config/osv-scanner.toml").matchAll(
        /^id = "(RUSTSEC-[\d-]+)"$/gm,
      ),
    ].map((m) => m[1]),
  );
  assert.ok(deny.size > 0);
  for (const id of deny)
    assert.ok(osv.has(id), `${id} is accepted by cargo-deny but not OSV`);
  for (const line of read("config/osv-scanner.toml")
    .split("[[IgnoredVulns]]")
    .slice(1))
    assert.match(
      line,
      /^reason = ".+"$/m,
      "Every accepted OSV advisory gives its reason",
    );
});

test("wallet and landing release records must publish the approved contacts and policy", () => {
  const contact = "mailto:reports@example.invalid";
  const backup = "https://reports.example.invalid/private";
  const policy = "https://example.invalid/policy";
  const now = Date.UTC(2029, 0, 1);
  for (const host of ["sealpool.app", "app.sealpool.app"]) {
    const canonical = `https://${host}/.well-known/security.txt`;
    const record = [
      `Canonical: ${canonical}`,
      `Contact: ${contact}`,
      `Contact: ${backup}`,
      `Policy: ${policy}`,
      "Expires: 2030-01-01T00:00:00Z",
    ].join("\r\n");
    const check = (contents: string, days = 0) =>
      verifyContactRecord(
        contents,
        canonical,
        [contact, backup],
        [policy],
        now,
        days,
      );
    check(record);
    check(record, 364);
    assert.throws(() => check(record, 365), /Renew security/);
    assert.throws(() => check(record.replace(contact, backup)), /contact/);
    assert.throws(
      () => check(record.replace(`Policy: ${policy}`, "# no policy")),
      /policy/,
    );
    assert.throws(
      () =>
        check(
          record.replace(
            canonical,
            "https://unknown.invalid/.well-known/security.txt",
          ),
        ),
      /canonical/,
    );
    assert.throws(() => check(record.replace("2030-01", "2028-01")), /Expires/);
    assert.throws(
      () => check(record + "\nExpires: 2031-01-01T00:00:00Z"),
      /Expires/,
    );
  }
});

test("the release preflight checks the built files for both site origins", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "seal-security-contacts-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const script = "scripts/ops/check-security-contacts.ts";
  await mkdir(join(fixture, "scripts/ops"), { recursive: true });
  await copyFile(join(root, script), join(fixture, script));
  const contact = "mailto:report@example.invalid";
  const policy = "https://example.invalid/policy";
  const run = (...extra: string[]) =>
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        script,
        ...extra,
        "--contact",
        contact,
        "--policy",
        policy,
      ],
      { cwd: fixture, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  for (const [site, host] of [
    ["web", "app.sealpool.app"],
    ["landing", "sealpool.app"],
  ]) {
    const folder = join(fixture, "apps", site, "dist/.well-known");
    await mkdir(folder, { recursive: true });
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    await writeFile(
      join(folder, "security.txt"),
      `Contact: ${contact}\nPolicy: ${policy}\nCanonical: https://${host}/.well-known/security.txt\nExpires: ${expires}\n`,
    );
  }
  assert.match(run(), /app\.sealpool\.app[\s\S]*for sealpool\.app/);
  assert.throws(() => run("--renew-within-days", "2"), /Renew security/);
  for (const days of ["", "-1", "1.1", "NaN", "Infinity"])
    assert.throws(() => run(`--renew-within-days=${days}`), /whole number/);
  const landing = join(fixture, "apps/landing/dist/.well-known/security.txt");
  await writeFile(
    landing,
    readFileSync(landing, "utf8").replace(
      `Policy: ${policy}`,
      "# pending approval",
    ),
  );
  assert.throws(run, /policy must match/);
});

test("the reporting policy is a public landing asset shared by both origins", () => {
  const policy = read("apps/landing/public/security-policy.txt");
  for (const site of ["landing", "web"]) {
    const record = read(`apps/${site}/public/.well-known/security.txt`);
    assert.match(
      record,
      /^Policy: https:\/\/sealpool\.app\/security-policy\.txt$/m,
    );
    const mailbox = record.match(/^Contact: mailto:(\S+)$/m)?.[1];
    assert.ok(mailbox && policy.includes(mailbox));
  }
});
