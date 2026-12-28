/** Shared by the Make launchers before any npm dependencies are installed. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

export const mainnetCommit = "4a4b590191cab4983f159ade130e464811d39dc5";

export function coreRunDirectory(network: "ethereum" | "base") {
  const override =
    network === "ethereum" ? process.env.ETH_RUN : process.env.BASE_RUN;
  return resolve(
    override ||
      join(
        homedir(),
        ".local/share/seal-mainnet",
        mainnetCommit.slice(0, 9),
        network,
      ),
  );
}

export function clearSigningKeys() {
  delete process.env.DEPLOYER_KEY;
  delete process.env.SEAL_DEPLOYER_PRIVATE_KEY;
  delete process.env.SEAL_TESTNET_PRIVATE_KEY;
}

function forgeVersion(binary: string) {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (result.status === 0)
    return /^forge Version: (\d+\.\d+\.\d+)-/.exec(result.stdout)?.[1];
}

/** Both the dependency check and `just build-contracts` invoke forge by name. */
export function selectForge() {
  const policy = new URL(
    "../../config/production-toolchain.json",
    import.meta.url,
  );
  const pinned: string = JSON.parse(readFileSync(policy, "utf8")).foundry;
  const current = forgeVersion("forge");
  if (current === pinned) {
    console.log(`Forge ${pinned} on PATH`);
    return;
  }

  const home = resolve(process.env.FOUNDRY_DIR || join(homedir(), ".foundry"));
  for (const directory of [
    join(home, "versions/foundry-rs/foundry", "v" + pinned),
    join(home, "versions", pinned),
    join(home, "bin"),
  ]) {
    if (forgeVersion(join(directory, "forge")) !== pinned) continue;
    process.env.PATH = directory + delimiter + process.env.PATH;
    console.log(`Using Forge ${pinned} from ${directory} for this command.`);
    return;
  }

  console.error(
    `Forge ${pinned} required (found ${current ?? "no usable forge"} on PATH). Run foundryup --install ${pinned} and retry.`,
  );
  process.exit(1);
}
