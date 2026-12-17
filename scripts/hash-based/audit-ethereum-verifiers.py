"""Compare the candidate's compiled custody and verifier runtimes to an Ethereum deployment."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from compiled_runtime import CONTRACTS, ROOT, cast, compiled_runtime, read_json
from ethereum_review import candidate_build, check_comparison, resolve_links, revision, sha


def rpc(url, method, *params):
    query = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    reply = subprocess.run(
        ["curl", "--fail", "--silent", "--max-time", "30", "-H", "Content-Type: application/json",
         "--data-binary", "@-", url], input=json.dumps(query), text=True, capture_output=True,
    )
    if reply.returncode:
        raise RuntimeError(f"{method} transport failed (curl exit {reply.returncode})")
    message = json.loads(reply.stdout)
    if message.get("id") != 1 or message.get("result") is None or "error" in message:
        raise ValueError(f"{method} returned no verified result")
    return message["result"]


def regenerated_sources(generator, key):
    expected = CONTRACTS / "src/contracts/seal/verifiers"
    with TemporaryDirectory() as temporary:
        out = Path(temporary)
        commands = [
            ["gen-sol-hasher"], ["gen-sol-transact"], ["gen-sol-consolidate"],
            ["gen-sol-root", "--key", str(key), "--name", "RootTransact16P100", "--paths", "1"],
        ]
        for command in commands:
            subprocess.run([str(generator), *command, "--out", str(out)], check=True,
                           cwd=ROOT / "crates", stdout=sys.stderr)
        files = {}
        for path in sorted(out.rglob("*.sol")):
            name = path.relative_to(out)
            data = path.read_bytes()
            if data != (expected / name).read_bytes():
                raise ValueError(f"Regenerated verifier source mismatch at {name}")
            files[str(name)] = hashlib.sha256(data).hexdigest()
        required = {"Poseidon1KB16.sol", "generated/Poseidon1Zeros.sol",
                    "RootVerifierTransact16P100.sol", "generated/RootTransact16P100Constants.sol",
                    "generated/RootTransact16P100Data.sol"}
        for profile in ("Transact", "Consolidate"):
            required.update((f"{profile}VerifierP100T.sol", f"{profile}ConstraintsP100T.sol",
                             f"generated/{profile}P100TConstants.sol", f"generated/{profile}P100TData.sol"))
        if set(files) != required:
            raise ValueError("Incomplete or unexpected generated verifier sources")
        return files


def source_record(generator):
    key = CONTRACTS / "test/fixtures/seal/batch/root16.key"
    return dict(
        sourceCommit=subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
        rootKeySha256=sha(key),
        generatorSha256=sha(generator),
        generatedSources=regenerated_sources(generator, key),
    )


def audit(run, local_evm, block, generator):
    if urlsplit(local_evm).hostname not in ("127.0.0.1", "::1", "localhost"):
        raise ValueError("A loopback EVM is required to rebuild the data contracts")
    subprocess.run(["git", "diff", "--quiet", "HEAD", "--", "crates", "vendor",
                    "seal-pool/packages/contracts/src", "seal-pool/packages/contracts/foundry.toml",
                    "seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key"],
                   cwd=ROOT, check=True)
    source = source_record(generator)
    wallet = read_json(run / "mainnet-config.json")
    receipts = read_json(run / "deployment-receipts.json")
    url = wallet["rpcUrl"]
    if receipts["chainId"] != 1 or wallet["chainId"] != 1 or int(rpc(url, "eth_chainId"), 16) != 1:
        raise ValueError("Expected Ethereum chain ID 1")
    fork = wallet.get("fork")
    client = rpc(url, "web3_clientVersion").lower()
    if wallet["local"] != bool(fork) or ("anvil" in client) != bool(fork):
        raise ValueError("Deployment and RPC disagree about the rehearsal environment")
    if fork:
        anchor = rpc(url, "eth_getBlockByNumber", hex(fork["blockNumber"]), False)
        if rpc(url, "anvil_nodeInfo")["forkConfig"]["forkBlockNumber"] != fork["blockNumber"] or anchor["hash"] != fork["blockHash"]:
            raise ValueError("Fork origin differs from the deployment record")
    checkpoint = rpc(url, "eth_getBlockByNumber", block or ("latest" if fork else "finalized"), False)
    tag = checkpoint["number"]
    entries = {item["name"]: item for item in receipts["contracts"]}
    if len(entries) != len(receipts["contracts"]):
        raise ValueError("Duplicate contract role in deployment receipts")

    def address(name):
        return entries[name]["address"]

    cfg = wallet["sealPool"]
    if not (cfg["pool"].lower() == wallet["pool"].lower() == receipts["pool"].lower() == address("SealPool").lower()):
        raise ValueError("Wrong pool in wallet or deployment receipts")
    immutables = resolve_links(entries, cfg)

    comparisons = []
    for name, replacements in immutables.items():
        code, compiler = compiled_runtime(name, replacements, local_evm, verify_sources=True)
        observed = rpc(url, "eth_getCode", address(name), tag)
        built_hash, chain_hash = cast("keccak", code), cast("keccak", observed)
        pin = entries[name]["codeHash"]
        comparisons.append(dict(name=name, address=address(name), compiler=compiler, immutables=replacements,
                                compiledKeccak256=built_hash, chainKeccak256=chain_hash, receiptKeccak256=pin,
                                runtimeBytes=(len(observed) - 2) // 2,
                                matched=observed != "0x" and code.lower() == observed.lower() and chain_hash == pin))
    if rpc(url, "eth_getBlockByNumber", tag, False)["hash"] != checkpoint["hash"]:
        raise ValueError("Verification block changed during comparison")
    return dict(environment="ethereum-fork" if fork else "ethereum", fork=fork, chainId=1,
                block=int(tag, 16), blockHash=checkpoint["hash"],
                deploymentCommit=receipts["release"]["commit"], runtimes=comparisons, **source)


def review(generator, run=None, local_evm=None, block=None):
    commit = revision()
    if run is None:
        report = dict(environment="source-only", **source_record(generator))
    else:
        report = audit(run, local_evm, block, generator)
    build = candidate_build(report["rootKeySha256"])
    if run is not None:
        check_comparison(commit, build, report)
    if revision() != commit or sha(generator) != report["generatorSha256"]:
        raise ValueError("Candidate inputs changed during review")
    return dict(format="seal-verifier-review-v1", build=build, **report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", action="store_true",
                        help="record a clean build, requiring matching revisions if --run is supplied")
    parser.add_argument("--run", type=Path, help="directory of the finalized deployment records")
    parser.add_argument("--constructor-rpc", default="http://127.0.0.1:18545", help="independent local EVM for creation-bytecode evaluation")
    parser.add_argument("--block", help="Ethereum block tag or hex number, defaults to finalized on L1")
    parser.add_argument("--seal-stark", type=Path, default=ROOT / "crates/target/release/seal-stark",
                        help="release generator built from this checkout")
    args = parser.parse_args()
    if args.run is None and (not args.candidate or args.block is not None):
        parser.error("supply --run for an Ethereum comparison or --candidate alone for source review")
    generator = args.seal_stark.resolve()
    if args.candidate:
        report = review(generator, args.run, args.constructor_rpc, args.block)
    else:
        report = audit(args.run, args.constructor_rpc, args.block, generator)
    print(json.dumps(report, indent=2))
    if args.run is not None and not all(item["matched"] for item in report["runtimes"]):
        raise SystemExit(1)
