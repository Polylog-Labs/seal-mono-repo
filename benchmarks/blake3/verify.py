"""Run the verifier in an ephemeral, local Osaka chain with standard limits."""

import argparse
import json
import os
import socket
import subprocess
import time
import urllib.request
from pathlib import Path

if not __debug__:
    raise RuntimeError("Assertions are required")
BASE = "64827ac5d7a8d528ac2e086a8aa31c9701b52cda"
ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = Path("seal-pool/packages/contracts/src/contracts/seal/verifiers")
SOLC = os.environ.get("SOLC", "solc")


def compile_verifiers(baseline):
    names = []
    for t in ("Transact", "Consolidate"):
        names.extend(
            [
                f"I{t}Verifier.sol",
                f"{t}VerifierP100T.sol",
                f"{t}ConstraintsP100T.sol",
                f"generated/{t}P100TConstants.sol",
                f"generated/{t}P100TData.sol",
            ]
        )

    def source(name):
        path = CONTRACTS / name
        if baseline:
            return subprocess.check_output(
                ["git", "show", f"{BASE}:{path}"], cwd=ROOT, text=True
            )
        return (ROOT / path).read_text()

    req = {
        "language": "Solidity",
        "sources": {k: {"content": source(k)} for k in names},
        "settings": {
            "viaIR": True,
            "optimizer": {"enabled": True, "runs": 500},
            "metadata": {"appendCBOR": False, "bytecodeHash": "none"},
            "evmVersion": "cancun",
            "outputSelection": {
                "*": {"*": ["evm.bytecode.object", "evm.methodIdentifiers"]}
            },
        },
    }
    out = json.loads(
        subprocess.check_output(
            [SOLC, "--standard-json"], input=json.dumps(req).encode()
        )
    )
    for error in out.get("errors", []):
        if error["severity"] == "error":
            raise RuntimeError(error["formattedMessage"])
    return {
        k: obj["evm"]
        for contracts in out["contracts"].values()
        for k, obj in contracts.items()
    }


def rpc(method, *params):
    data = json.dumps(
        {"id": 1, "jsonrpc": "2.0", "method": method, "params": params}
    ).encode()
    with urllib.request.urlopen(
        urllib.request.Request(url, data, {"Content-Type": "application/json"}),
        timeout=30,
    ) as r:
        result = json.load(r)
        if "error" in result:
            raise ValueError(result["error"])
        return result["result"]


def execute(init, to=None):
    args = {"from": account, "data": "0x" + init, "gas": hex(2**24)}
    if to is not None:
        args["to"] = to
    tx = rpc("eth_sendTransaction", args)
    for i in range(200):
        receipt = rpc("eth_getTransactionReceipt", tx)
        if receipt:
            break
        time.sleep(0.05)
    gas = int(receipt["gasUsed"], 16)
    if receipt["status"] != "0x1":
        print("reverted at", gas, flush=True)
        rpc("eth_call", args, "latest")
        raise RuntimeError("transaction failed")
    if to is not None:
        result = rpc("eth_call", args, "latest")
        if int(result, 16) != 1:
            raise ValueError("wrong return", result)
    return receipt["contractAddress"], gas


def code_len(address):
    return (len(rpc("eth_getCode", address, "latest")) - 2) // 2


def measure(name, kind, D, artifacts):
    target = "Transact" if kind in ["withdraw", "transfer"] else "Consolidate"
    data = artifacts[target + "P100TData"]
    verifier = artifacts[target + "VerifierP100T"]

    def bytecode(o):
        return o["bytecode"]["object"].removeprefix("0x")

    addr, data_gas = execute(bytecode(data))
    verifier_addr, creation = execute(bytecode(verifier) + addr[2:].zfill(64))
    ood = (
        "0x"
        + rpc("eth_call", {"to": verifier_addr, "data": "0x368bc0a3"}, "latest")[-40:]
    )
    pk = (D / (kind + ".pv")).read_bytes()
    proof = (D / (kind + ".proof")).read_bytes()
    selector = verifier["methodIdentifiers"][
        "verify(bytes,uint256[" + str(len(pk) // 32) + "])"
    ]
    args = (
        bytes.fromhex(selector)
        + (len(pk) + 32).to_bytes(32, "big")
        + pk
        + len(proof).to_bytes(32, "big")
        + proof
        + bytes(-len(proof) % 32)
    )

    _, gas = execute(args.hex(), verifier_addr)
    result = {
        "implementation": name,
        "statement": kind,
        "proof_bytes": len(proof),
        "calldata_bytes": len(args),
        "gas": gas,
        "creation": creation,
        "data_creation": data_gas,
        "verifier_bytes": code_len(verifier_addr),
        "constraints_bytes": code_len(ood),
        "data_bytes": code_len(addr),
        "floor": 21000 + 10 * (4 * len(args) - 3 * args.count(0)),
    }
    print(json.dumps(result))
    (D / "gas.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("implementation", choices=["baseline", "b3"])
    parser.add_argument("kind", choices=["transfer", "withdraw", "eight", "three"])
    parser.add_argument("directory", type=Path)
    cfg = parser.parse_args()
    artifacts = compile_verifiers(cfg.implementation == "baseline")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen(
        [
            "anvil",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--hardfork",
            "osaka",
            "--silent",
            "--threads",
            "1",
        ],
        stdout=subprocess.DEVNULL,
    )
    try:
        for i in range(100):
            try:
                if rpc("eth_chainId") != "0x7a69":
                    raise ValueError("expected local chain")
                account = rpc("eth_accounts")[0]
                break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError("Anvil startup timed out")
        if proc.poll() is not None:
            raise RuntimeError("Anvil failed to start")
        measure(cfg.implementation, cfg.kind, cfg.directory, artifacts)
    finally:
        proc.terminate()
        proc.wait()
