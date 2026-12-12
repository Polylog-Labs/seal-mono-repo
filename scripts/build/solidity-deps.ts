import {
  access,
  mkdir,
  symlink,
} from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { prepareCompatibleSolidity } from "../lib/solidity-source-compat.ts";
const root = fileURLToPath(new URL("../../", import.meta.url));

// Every contract build and test calls `forge` from PATH. Stop early with a clear fix when that is
// not the pinned Foundry, because an older forge compiles and tests differently.
{
  const { readFile } = await import("node:fs/promises");
  const pinned = JSON.parse(
    await readFile(resolve(root, "config/production-toolchain.json"), "utf8"),
  ).foundry as string;
  let found = "";
  try {
    found = (await execute("forge", ["--version"])).stdout;
  } catch {
    /* Reported below. */
  }
  if (!found.includes(`${pinned}-`)) {
    const where = await execute("sh", ["-c", "command -v forge || true"]).then(
      (r) => r.stdout.trim(),
      () => "",
    );
    throw new Error(
      `Foundry ${pinned} is required, but forge on PATH is ${
        found.split("\n")[0] || "missing"
      }${where ? ` (${where})` : ""}. Put the pinned Foundry first, for example\n` +
        `  export PATH="$HOME/.foundry/bin:$PATH"\n` +
        `or install it with: foundryup --install ${pinned}`,
    );
  }
}
function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: "inherit" });
    p.on("error", reject);
    p.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)),
    );
  });
}
// Compile forge-std with the pinned compiler used by the pool tests.
const revision = "3b20d60d14b343ee4f908cb8079495c07f5e8981";
const target = resolve(root, ".local/solidity-deps/forge-std");
try {
  await access(resolve(target, "src/Test.sol"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  await mkdir(target, { recursive: true });
  await run("git", ["init", "--quiet"], target);
  await run("git", ["fetch", "--quiet", "--depth", "1",
    "https://github.com/foundry-rs/forge-std.git", revision], target);
  await run("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], target);
}
const { stdout } = await execute("git", ["rev-parse", "HEAD"], { cwd: target });
if (stdout.trim() !== revision) throw new Error("Wrong forge-std revision");
await execute("git", ["diff", "--exit-code", "HEAD", "--"], { cwd: target });
await prepareCompatibleSolidity(
  resolve(target, "src"),
  resolve(root, ".local/solidity-compat/forge-std/src"),
);
await prepareCompatibleSolidity(
  resolve(root, "config/npm/node_modules/@openzeppelin/contracts"),
  resolve(root, ".local/solidity-compat/openzeppelin-contracts"),
);
await symlink(
  "../../../../.local/solidity-compat/openzeppelin-contracts",
  resolve(root, "seal-pool/packages/contracts/lib/openzeppelin-contracts"),
  "dir",
).catch((error) => {
  if (error.code !== "EEXIST") throw error;
});
