"""Rebuild the deployed runtime of a SEAL contract from the candidate Forge artifacts."""
from functools import cache
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = ROOT / "seal-pool/packages/contracts"


def read_json(path):
    return json.loads(path.read_text())


def cast(*args):
    return subprocess.check_output(["cast", *map(str, args)], text=True).strip()


def candidate_artifact(name):
    contract = name.split()[0]
    if contract == "SepoliaAToken":
        source = "SepoliaAaveV3"
    elif contract.startswith("RootTransact16P100Data"):
        source = "RootTransact16P100Data"
    else:
        source = contract
    # Forge can put another profile of the same source under e.g. out/settlement/.
    # Select by source before ranking profiles, as the deployment script does.
    artifacts = []
    sources = set()
    for path in sorted((CONTRACTS / "out").rglob(f"{source}.sol/{contract}.*json")):
        artifact = read_json(path)
        origin = artifact["ast"]["absolutePath"]
        if source == "SepoliaAaveV3":
            if origin != "test/mocks/SepoliaAaveV3.sol":
                continue
        elif not origin.startswith("src/contracts/seal/") or not origin.endswith(f"/{source}.sol"):
            continue
        sources.add(origin)
        artifacts.append(artifact)
    if not artifacts:
        raise FileNotFoundError(f"build artifact for {contract}")
    if len(sources) != 1:
        raise ValueError(f"Multiple sources for {contract}")

    def rank(artifact):
        settings = artifact["metadata"]["settings"]
        return bool(settings.get("viaIR")), settings["optimizer"]["runs"]

    # Match the deployment artifact selection in scripts/lib/seal-artifacts.ts.
    return max(artifacts, key=rank)


@cache
def source_hash(path):
    encoded = "0x" + path.read_bytes().hex()
    return subprocess.check_output(["cast", "keccak"], input=encoded, text=True).strip()


def verify_artifact_sources(artifact):
    sources = artifact["metadata"]["sources"]
    if not sources:
        raise ValueError("No candidate compiler source metadata")
    for name, source in sources.items():
        path = (CONTRACTS / name).resolve()
        if not path.is_relative_to(CONTRACTS.resolve()):
            # setup-contracts links this package to its generated compatibility copy.
            # Compare the resolved file to the exact expected path, without following
            # any additional links on the expected side.
            relative = Path(name)
            if (relative.parts[:2] != ("lib", "openzeppelin-contracts")
                    or path != ROOT / ".local/solidity-compat" / relative.relative_to("lib")):
                raise ValueError(f"Unexpected compiler source {name}")
        if source_hash(path) != source["keccak256"]:
            raise ValueError(f"Build artifact differs from candidate source {name}")


def compiler_profile(artifact):
    settings = artifact["metadata"]["settings"]
    via_ir, runs = bool(settings.get("viaIR")), settings["optimizer"]["runs"]
    return dict(
        solc=artifact["metadata"]["compiler"]["version"],
        via_ir=via_ir,
        optimizer_runs=runs,
        evm_version=settings["evmVersion"],
    )


def immutable_layout(name, artifact):
    runtime = artifact["deployedBytecode"]
    refs = runtime.get("immutableReferences", {})
    names = {
        str(node["id"]): node["name"]
        for definition in artifact["ast"]["nodes"]
        if definition["nodeType"] == "ContractDefinition"
        for node in definition["nodes"]
        if node.get("mutability") == "immutable"
    }
    # Forge may attach one source AST to artifacts from multiple compiler profiles.
    # In that case its variable IDs have a common offset from the runtime references.
    ref_ids = sorted(map(int, refs))
    ast_ids = sorted(map(int, names))
    if ref_ids and not set(refs).issubset(names):
        offsets = {ast - ref for ast, ref in zip(ast_ids, ref_ids)}
        if len(ast_ids) != len(ref_ids) or len(offsets) != 1:
            raise ValueError(f"{name}: cannot reconcile the Solidity AST and immutable references")
        offset = offsets.pop()
        names = {str(int(key) - offset): label for key, label in names.items()}
    layout = {names[key]: locations for key, locations in refs.items()}
    if len(layout) != len(refs):
        raise ValueError(f"{name}: duplicate immutable name")
    return layout


def compiled_runtime(name, values, local_evm, *, verify_sources=False):
    contract = name.split()[0]
    artifact = candidate_artifact(name)
    if verify_sources:
        verify_artifact_sources(artifact)
    profile = compiler_profile(artifact)
    if "P100TData" in contract or contract.startswith("RootTransact16P100Data"):
        image = cast("call", "--rpc-url", local_evm, "--create", artifact["bytecode"]["object"])
        return image, profile

    runtime = artifact["deployedBytecode"]
    layout = immutable_layout(name, artifact)
    if set(layout) != set(values):
        raise ValueError(f"{name}: candidate immutable declarations differ from the supplied values")
    code = bytearray.fromhex(runtime["object"][2:])
    for key, locations in layout.items():
        value = values[key]
        if isinstance(value, str):
            value = int(value, 16)
        for location in locations:
            start, length = location["start"], location["length"]
            code[start:start + length] = value.to_bytes(length, "big")
    return "0x" + code.hex(), profile
