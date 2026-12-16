"""Reproducible build identity for the V1 custody and proof contracts."""

import hashlib
import json
import re
import subprocess

from compiled_runtime import (
    CONTRACTS,
    ROOT,
    candidate_artifact,
    cast,
    compiler_profile,
    immutable_layout,
    verify_artifact_sources,
)


# Values name either a deployed role or a pool configuration field. The same
# map drives both the source report and the deployed immutable substitutions.
LINKS = {
    "SealPool": {
        "hasher": "Poseidon1KB16",
        "verifier": "TransactVerifierP100T",
        "consolidateVerifier": "ConsolidateVerifierP100T",
        "rootVerifier": "BatchSettlement",
        "aavePool": "config.aavePool",
        "weth": "config.weth",
        "POOL_MANAGER": "config.poolManager",
    },
    "Poseidon1KB16": {},
    "BatchSettlement": {"aggregateVerifier": "RootVerifierTransact16P100"},
    "RootVerifierTransact16P100": {f"DATA{i}": f"RootTransact16P100Data{i}" for i in range(3)},
}
for prefix in ("Transact", "Consolidate"):
    data = f"{prefix}P100TData"
    stage = f"{prefix}ConstraintsP100T"
    LINKS[data] = {}
    LINKS[stage] = {"DATA": data}
    LINKS[f"{prefix}VerifierP100T"] = {"DATA": data, "OOD": stage}
for i in range(3):
    LINKS[f"RootTransact16P100Data{i}"] = {}


def resolve_links(entries, pool):
    def address(target):
        if target.startswith("config."):
            return pool[target.removeprefix("config.")]
        return entries[target]["address"]

    return {
        role: {field: address(target) for field, target in fields.items()}
        for role, fields in LINKS.items()
    }


def command(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def revision():
    if command("git", "status", "--porcelain", "--untracked-files=normal"):
        raise ValueError("Run the candidate check from a clean checkout")
    return command("git", "rev-parse", "HEAD")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def verifier_parameters(profile):
    constants = f"generated/{profile}Constants.sol"
    source = (CONTRACTS / "src/contracts/seal/verifiers" / constants).read_text()

    def value(key):
        (number,) = re.findall(rf"\bconstant {key} = (\d+);", source)
        return int(number)

    return dict(constants=constants, queries=value("NUM_QUERIES"), queryPowBits=value("POW_BITS"))


def contract_record(name, creation):
    artifact = candidate_artifact(name)
    verify_artifact_sources(artifact)
    metadata = artifact["metadata"]
    settings = metadata["settings"]
    if list(settings["compilationTarget"].values()) != [name]:
        raise ValueError(f"Unexpected compilation target for {name}")
    layout = immutable_layout(name, artifact)
    if set(layout) != set(LINKS[name]):
        raise ValueError(f"Unexpected immutable fields for {name}")

    code_hash = cast("keccak", artifact["bytecode"]["object"])
    if creation is not None and code_hash != creation["creationKeccak256"]:
        raise ValueError(f"Release creation differs for {name}")
    record = dict(
        name=name,
        compiler=compiler_profile(artifact),
        compilerSettingsSha256=hashlib.sha256(
            json.dumps(settings, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest(),
        sources={path: data["keccak256"] for path, data in sorted(metadata["sources"].items())},
        creationKeccak256=code_hash,
        immutableLinks={
            key: dict(target=target, locations=layout[key])
            for key, target in LINKS[name].items()
        },
    )
    # The two constraints contracts are constructed by their respective
    # direct verifiers and do not have independent deployment transactions.
    if creation is None:
        parent = name.replace("Constraints", "Verifier")
        if LINKS.get(parent, {}).get("OOD") != name:
            raise ValueError(f"Missing Ethereum creation for {name}")
        record["createdBy"] = parent
    if creation is not None and "dataCodeHash" in creation:
        # Table constructors return a literal. The solc fallback is unused.
        record.update(dataCodeHash=creation["dataCodeHash"], runtimeBytes=creation["runtimeBytes"])
    else:
        template = artifact["deployedBytecode"]["object"]
        length = len(bytes.fromhex(template.removeprefix("0x")))
        if creation is not None and creation["runtimeBytes"] != length:
            raise ValueError(f"Release runtime size differs for {name}")
        record.update(templateKeccak256=cast("keccak", template), runtimeBytes=length)
    return record


def candidate_build(key_hash):
    command("node", "--experimental-strip-types", "scripts/build/release-stark-prover.ts", "--check")
    build = json.loads(command("node", "--experimental-strip-types", "scripts/release/ethereum-build.ts"))
    if key_hash != build["rootKeySha256"]:
        raise ValueError("Different root key in the Ethereum build")
    profiles = {
        name: verifier_parameters(name)
        for name in ("TransactP100T", "ConsolidateP100T", "RootTransact16P100")
    }
    root = profiles["RootTransact16P100"]
    if any(root[k] != build["root"][k] for k in ("queries", "queryPowBits")):
        raise ValueError("Recursive parameters disagree with the Ethereum build")
    creations = {item["name"]: item for item in build["creations"]}
    return dict(
        version=build["version"],
        gitTree=command("git", "rev-parse", "HEAD^{tree}"),
        root=build["root"],
        profiles=profiles,
        proverManifestSha256=build["proverManifestSha256"],
        gasSourceDigest=build["gasSourceDigest"],
        inputsSha256={p: sha(ROOT / p) for p in (
            "crates/Cargo.lock",
            "crates/rust-toolchain.toml",
            "config/npm/package-lock.json",
            "clients/memo/package-lock.json",
            "seal-cli/Cargo.lock",
            "intent-service-rs/Cargo.lock",
            "vendor/p3-recursion-3a69ba6.diff",
            "vendor/p3-recursion-3a69ba6/Cargo.toml",
            "vendor/p3-fri-0.9.0-rc.2.diff",
            "vendor/p3-merkle-tree-0.9.0-rc.2.diff",
            "config/measured-gas.json",
            "seal-pool/packages/contracts/foundry.toml",
            "seal-pool/packages/contracts/remappings.txt",
            "seal-pool/packages/contracts/deployments/profiles/ethereum.json",
        )},
        envelopeSourcesSha256={p: sha(ROOT / p) for p in (
            "clients/memo/src/memo.ts",
            "crates/seal-client/src/memo.rs",
            "intent-service-rs/src/xwing.rs",
            "seal-cli/src/memo.rs",
            "seal-cli/src/xwing.rs",
            "seal-pool/packages/sdk/src/stark/memo.ts",
            "seal-pool/packages/sdk/src/stark/wallet.ts",
            "seal-pool/packages/sdk/src/xwing.ts",
        )},
        contracts=[contract_record(name, creations.get(name)) for name in LINKS],
    )


def check_comparison(commit, build, report):
    if report["sourceCommit"] != commit or report["deploymentCommit"] != commit:
        raise ValueError("The deployment and source must name the same candidate commit")
    runtimes = {item["name"]: item for item in report["runtimes"]}
    if len(report["runtimes"]) != len(LINKS) or set(runtimes) != set(LINKS):
        raise ValueError("Incomplete runtime comparison")
    for item in build["contracts"]:
        name = item["name"]
        deployed = runtimes[name]
        if not deployed["matched"] or deployed["runtimeBytes"] != item["runtimeBytes"]:
            raise ValueError(f"Deployment differs for {name}")
        if deployed["compiler"] != item["compiler"]:
            raise ValueError(f"Compiler profile differs for {name}")
        if "dataCodeHash" in item and item["dataCodeHash"] != deployed["compiledKeccak256"]:
            raise ValueError(f"Table code differs for {name}")
