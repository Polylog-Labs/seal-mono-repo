"""Compare the P100T deployment journal, Sepolia and a local Forge build."""

import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = ROOT / "seal-pool/packages/contracts"
NAMES = ("TransactVerifierP100T", "TransactP100TData", "TransactConstraintsP100T")


def cast(*args):
    return subprocess.check_output(["cast", *args], text=True).strip()


def rpc(method, *params):
    request = Request(
        os.environ["ETHEREUM_SEPOLIA_RPC"],
        json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)).encode(),
        {"Content-Type": "application/json"},
    )
    with urlopen(request, timeout=30) as response:
        payload = json.load(response)
    if "error" in payload or payload.get("result") is None:
        raise RuntimeError(f"{method}: {payload}")
    return payload["result"]


def candidate_runtime(name, immutables):
    directory = CONTRACTS / f"out/{name}.sol"
    if name == NAMES[1]:
        artifact = json.loads((directory / f"{name}.json").read_text())
        # The constructor returns the data image instead of the compiler template.
        return cast("call", "--rpc-url", "http://127.0.0.1:18545",
                    "--create", artifact["bytecode"]["object"])
    # The deployment path uses the via-IR 500-run profile for both contracts.
    for path in sorted(directory.glob(f"{name}.*json")):
        artifact = json.loads(path.read_text())
        settings = artifact["metadata"]["settings"]
        if settings.get("viaIR") and settings["optimizer"]["runs"] == 500:
            break
    else:
        raise FileNotFoundError(f"{name}: missing via-IR 500-run build")
    runtime = artifact["deployedBytecode"]
    refs = runtime["immutableReferences"]
    declarations = {
        str(node["id"]): node["name"]
        for contract in artifact["ast"]["nodes"]
        if contract["nodeType"] == "ContractDefinition"
        for node in contract["nodes"]
        if node.get("mutability") == "immutable"
    }
    if {declarations[key] for key in refs} != set(immutables):
        raise ValueError(f"{name}: immutable references differ from expected")
    code = bytearray.fromhex(runtime["object"][2:])
    for key, locations in refs.items():
        address = int(immutables[declarations[key]], 16)
        for location in locations:
            start, length = location["start"], location["length"]
            code[start:start + length] = address.to_bytes(length, "big")
    return "0x" + code.hex()


def main():
    journal = json.loads((ROOT / "config/sepolia/deployment-receipts.json").read_text())
    entries = {entry["name"]: entry for entry in journal["contracts"]}
    verifier, data, ood = (entries[name] for name in NAMES)
    chain = int(rpc("eth_chainId"), 16)
    if chain != 11155111 or chain != journal["chainId"]:
        raise ValueError(f"unexpected chain ID {chain}")
    block = rpc("eth_getBlockByNumber", sys.argv[1] if len(sys.argv) == 2 else "finalized", False)
    tag = block["number"]
    print("chain", chain, "block", int(tag, 16), tag, block["hash"], flush=True)

    good = True
    for entry in (data, verifier):
        receipt = rpc("eth_getTransactionReceipt", entry["hash"])
        match = (
            receipt["status"] == "0x1"
            and receipt["transactionHash"].lower() == entry["hash"].lower()
            and int(receipt["blockNumber"], 16) == entry["block"]
            and int(receipt["gasUsed"], 16) == int(entry["gas"])
            and receipt["contractAddress"].lower() == entry["address"].lower()
            and receipt["to"] is None
        )
        good &= match
        print("receipt", entry["name"], match, receipt["transactionHash"],
              receipt["blockHash"], receipt["contractAddress"])
    child = cast("compute-address", "--nonce", "1", verifier["address"]).split()[-1]
    nested = (
        child.lower() == ood["address"].lower()
        and verifier["hash"] == ood["hash"]
        and verifier["block"] == ood["block"]
    )
    good &= nested
    print("constructor child", nested, child)

    getters = {}
    for getter, entry in (("DATA", data), ("OOD", ood)):
        selector = cast("sig", getter + "()")
        result = rpc("eth_call", {"to": verifier["address"], "data": selector}, tag)
        match = result.lower() == "0x" + entry["address"][2:].lower().zfill(64)
        getters[getter] = match
        good &= match
        print("getter", getter, match, result)

    replacements = (
        {"DATA": data["address"], "OOD": ood["address"]},
        {},
        {"DATA": data["address"]},
    )
    links_match = (all(getters.values()), getters["DATA"], getters["OOD"] and nested)
    for name, immutables, linked in zip(NAMES, replacements, links_match, strict=True):
        entry = entries[name]
        code = rpc("eth_getCode", entry["address"], tag)
        actual = cast("keccak", code)
        try:
            expected = cast("keccak", candidate_runtime(name, immutables))
        except FileNotFoundError:
            expected = None
        match = (
            linked and code != "0x" and (len(code) - 2) // 2 == entry["runtimeBytes"]
            and actual == expected == entry["codeHash"]
        )
        good &= match
        print("runtime", name, match, "bytes", (len(code) - 2) // 2,
              "chain", actual, "journal", entry["codeHash"], "candidate", expected)
    if rpc("eth_getBlockByNumber", tag, False)["hash"] != block["hash"]:
        raise RuntimeError("block hash changed during comparison")
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
