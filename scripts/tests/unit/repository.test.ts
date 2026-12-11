import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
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
  execFileSync(process.execPath, ["--experimental-strip-types", "scripts/build/release-stark-prover.ts", "--check"], { cwd: root });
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

test("a production build requires a reviewed SealPool deployment", () => {
  const mainnet = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/build/build-web.ts"],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        VERCEL_ENV: "production",
      },
    },
  );
  // The refusal is the production target's own check, made before anything is built.
  assert.notEqual(mainnet.status, 0);
  assert.match(
    mainnet.stderr,
    /A reviewed SealPool deployment is required/,
  );
});

test("the hosted app builds the committed Sepolia deployment", () => {
  // The pre-push hook runs this command with VERCEL_ENV=production, which
  // refuses a build that names no target.
  for (const file of ["vercel.json", "apps/web/vercel.json"]) {
    const { buildCommand } = JSON.parse(
      readFileSync(resolve(root, file), "utf8"),
    );
    assert.match(
      buildCommand,
      /scripts\/build\/build-web\.ts --target testnet$/,
      file,
    );
  }
});

test("the UI's gas budgets cover the hash-based pool's measured receipts", () => {
  execFileSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/lib/action-gas.ts", "--check"],
    { cwd: root, stdio: "pipe" },
  );
});
