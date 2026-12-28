import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// The actual Make targets and preview script run with no network or signing code.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "seal wallet "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  for (const dir of [
    "scripts/build",
    "config/base",
    "config/ethereum",
    "temp",
    "apps/web/dist",
  ])
    mkdirSync(path(dir), { recursive: true });
  for (const file of ["Makefile", "scripts/build/preview-mainnet.sh"])
    copyFileSync(new URL("../../../" + file, import.meta.url), path(file));
  for (const network of ["base", "ethereum"])
    writeFileSync(path("config/" + network + "/mainnet-config.json"), network);
  writeFileSync(path(".env"), "exit 12\n");
  writeFileSync(
    path("just"),
    `#!/bin/sh
set -eu
test -z "\${DEPLOYER_KEY-}\${SEAL_WALLET_REHEARSAL_RUN-}\${VITE_CONFIG_URL-}"
echo "$*" >> commands
if test "$1" = install; then
    mkdir -p node_modules/.bin
    cp vite node_modules/.bin/vite
    exit 0
fi
test ! -f fail || exit 2
cp "config/$5/mainnet-config.json" apps/web/dist/
if test -f mismatch; then echo mismatch > apps/web/dist/mainnet-config.json; fi
`,
    { mode: 0o700 },
  );
  writeFileSync(
    path("vite"),
    `#!/bin/sh
set -eu
test -z "\${DEPLOYER_KEY-}\${SEAL_WALLET_REHEARSAL_RUN-}"
test "$VITE_CONFIG_URL" = /mainnet-config.json
test "$8" = --outDir
test -d "$9"
echo replaced > apps/web/dist/mainnet-config.json
test "$(cat "$9/mainnet-config.json")" = "$SEAL_WALLET_BUILD_NETWORK"
echo "$1 $2 $3 $4 $5 $6 $7 $8 $SEAL_WALLET_BUILD_NETWORK" >> commands
`,
    { mode: 0o700 },
  );
  function run(network: string) {
    const result = spawnSync("make", ["wallet-" + network], {
      cwd: root,
      encoding: "utf8",
      env: {
        HOME: root,
        PATH: root + ":" + process.env.PATH,
        TMPDIR: path("temp"),
        DEPLOYER_KEY: "unused",
        SEAL_WALLET_REHEARSAL_RUN: "fork",
        VITE_CONFIG_URL: "/testnet-config.json",
      },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(path("temp")), []);
    return result;
  }
  return {
    run,
    flag: (name: string) => writeFileSync(path(name), ""),
    commands: () => readFileSync(path("commands"), "utf8").trim().split("\n"),
  };
}

test("mainnet previews serve separate checked copies on fixed loopback ports", (t) => {
  const f = fixture(t);
  for (const network of ["base", "ethereum"]) {
    const result = f.run(network);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(f.commands(), [
    "install",
    "build-web --target mainnet --network base",
    "preview apps/web --host 127.0.0.1 --port 48153 --strictPort --outDir base",
    "build-web --target mainnet --network ethereum",
    "preview apps/web --host 127.0.0.1 --port 48101 --strictPort --outDir ethereum",
  ]);
});

for (const flag of ["fail", "mismatch"]) {
  test(
    "mainnet preview stops before serving on " +
      (flag === "fail" ? "build failure" : "wrong deployment"),
    (t) => {
      const f = fixture(t);
      f.flag(flag);
      assert.notEqual(f.run("base").status, 0);
      assert.deepEqual(f.commands(), [
        "install",
        "build-web --target mainnet --network base",
      ]);
    },
  );
}
