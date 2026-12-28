import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Provide a deterministic toolchain in an otherwise empty, offline checkout. */
export function installLauncher(root: string, launcher: string) {
  mkdirSync(join(root, "scripts/deploy"), { recursive: true });
  mkdirSync(join(root, "config"));
  for (const name of [
    "Makefile",
    "config/production-toolchain.json",
    "scripts/deploy/check-deploy.ts",
    "scripts/deploy/estimate.ts",
    "scripts/deploy/make-tools.ts",
    "scripts/deploy/output-safe-json.ts",
    "scripts/deploy/rehearsal-gas.json",
    "scripts/deploy/" + launcher,
  ])
    copyFileSync(
      new URL("../../../" + name, import.meta.url),
      join(root, name),
    );
  writeFileSync(join(root, "config/node-version"), process.versions.node);
  writeFileSync(
    join(root, "forge"),
    `#!/bin/sh
set -eu
test "$1" = --version
test -z "\${DEPLOYER_KEY-}\${SEAL_DEPLOYER_PRIVATE_KEY-}\${SEAL_TESTNET_PRIVATE_KEY-}"
echo "forge Version: \${FORGE_VERSION:-1.5.1}-stable"
`,
    { mode: 0o700 },
  );
}

export function installCachedForge(home: string, version = "1.5.1") {
  const dir = join(home, "versions/foundry-rs/foundry/v1.5.1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "forge"),
    `#!/bin/sh\ntest "$1" = --version && echo 'forge Version: ${version}-stable'\n`,
    { mode: 0o700 },
  );
}
