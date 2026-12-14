"""Run local EVM execution only. No network access or funded account required."""

import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

SOLC = os.environ.get("SOLC", "solc")
EVM = os.environ.get("EVM", "evm")
if not __debug__:
    raise RuntimeError("Run Python with assertions enabled")
vectors = Path(os.environ["VECTORS"])
poseidon = Path(
    "seal-pool/packages/contracts/src/contracts/seal/verifiers/Poseidon1KB16.sol"
)
baseline = "64827ac5d7a8d528ac2e086a8aa31c9701b52cda"
source = subprocess.check_output(["git", "show", f"{baseline}:{poseidon}"], text=True)
path = poseidon.with_name("Blake3Path.sol")
spec = {
    "language": "Solidity",
    "sources": {
        "benchmarks/blake3/Hashes.sol": {"content": Path("Hashes.sol").read_text()},
        str(path): {"content": (Path("../..") / path).read_text()},
    },
    "settings": {
        "optimizer": {"enabled": True, "runs": 833},
        "viaIR": True,
        "metadata": {"appendCBOR": False, "bytecodeHash": "none"},
        "evmVersion": "cancun",
        "outputSelection": {"*": {"*": ["evm.deployedBytecode.object"]}},
    },
}
out = json.loads(
    subprocess.check_output([SOLC, "--standard-json"], input=json.dumps(spec).encode())
)
for e in out.get("errors", []):
    if e["severity"] == "error":
        raise ValueError(e["formattedMessage"])
codes = {
    k: v["evm"]["deployedBytecode"]["object"]
    for contracts in out["contracts"].values()
    for k, v in contracts.items()
}
spec["sources"] = {poseidon.name: {"content": source}}
spec["settings"]["viaIR"] = False
p1 = json.loads(
    subprocess.check_output([SOLC, "--standard-json"], input=json.dumps(spec).encode())
)
codes["Poseidon1"] = p1["contracts"][poseidon.name]["Poseidon1KB16"]["evm"][
    "deployedBytecode"
]["object"]
assert (
    hashlib.sha256(bytes.fromhex(codes["Poseidon1"])).hexdigest()
    == "78ffc5259267cdcca3937057bf3e9916cf21205947491fc2db3975838e4eb095"
)
assert (
    hashlib.sha256(vectors.read_bytes()).hexdigest()
    == "dcb91ea8accc77e6d6e632af7cdc1a99a9f3ae78cf648da595c7d064db32f624"
)


def run(name, data):
    with tempfile.TemporaryDirectory() as d:
        inp = Path(d) / "input"
        inp.write_text(data.hex())
        code = Path(d) / "code"
        code.write_text(codes[name])
        ret = subprocess.check_output(
            [
                EVM,
                "run",
                "--statdump",
                "--codefile",
                str(code),
                "--inputfile",
                str(inp),
                "--gas",
                "500000000",
            ],
            stderr=subprocess.STDOUT,
        ).decode()
        gas = int(re.search(r"EVM gas used:\s*(\d+)", ret)[1])
        encoded = re.search(r"^0x([0-9a-fA-F]+)$", ret, re.MULTILINE)
        if not encoded:
            raise RuntimeError(ret[:280])
        return gas, bytes.fromhex(encoded[1])


vec = json.loads(vectors.read_text())["cases"]
for test in vec:
    n = test["input_len"]
    data = bytes(x % 251 for x in range(n))
    got = run("Blake3Digest", data)
    assert got[1].hex() == test["hash"][:64], (n, got[1].hex(), test["hash"][:64])
print("BLAKE3", len(vec), "official unkeyed 32-byte vectors passed")
leaf = b"\0\0\0\1" * 8
sib = [
    b"".join(((j * 8 + i + 1) * 7348591).to_bytes(4, "big") for i in range(8))
    for j in range(32)
]
roots = {
    t[1]: t[2]
    for t in [
        line.split() for line in Path(os.environ["RESULT"]).read_text().splitlines()
    ]
    if t[0] == "root"
}
for name, label in [
    ("Poseidon1", "Poseidon1"),
    ("Blake3Path", "BLAKE3"),
    ("KeccakPath", "Keccak256"),
]:
    gas, one = run(name, leaf + sib[0])
    tree, all_nodes = run(name, leaf + bytes(32) + b"".join(sib))
    assert len(all_nodes) == 1024 and len(one) == 32
    assert one == all_nodes[:32] and all_nodes[-32:].hex() == roots[label]
    for idx in [0, 0xA5EC33D9, 0xFFFFFFFF]:
        nodes = (
            all_nodes
            if idx == 0
            else run(name, leaf + idx.to_bytes(32, "big") + b"".join(sib))[1]
        )
        prev = leaf
        for j, s in enumerate(sib):
            pair = s + prev if (idx >> j) & 1 else prev + s
            _, prev = run(name, pair)
            assert nodes[32 * j : 32 * j + 32] == prev
    print(
        label,
        "code_bytes",
        len(codes[name]) // 2,
        "node_gas",
        gas,
        "path_gas",
        tree,
        "runtime_sha256",
        hashlib.sha256(bytes.fromhex(codes[name])).hexdigest(),
    )
