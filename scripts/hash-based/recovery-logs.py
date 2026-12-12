"""Decode the pool logs used by the words-only recovery check in e2e.sh."""

import json
import subprocess
import sys


def topic(signature):
    return subprocess.check_output(["cast", "keccak", signature], text=True).strip()


registered = topic("PositionRegistered(uint256,address,uint256)")
deposit = topic("Deposit(uint256,bytes32,uint256,uint256,uint256,bytes32)")
transact = topic("Transact(bytes32,bytes32,bytes32,bytes32,bytes32,uint256,bytes32,bytes32)")
consolidate = topic("Consolidate(bytes32[8],bytes32,uint256,bytes32,bytes32)")

positions, logs = [], []
with open(sys.argv[1]) as receipts:
    for receipt in json.load(receipts):
        tags = receipt["topics"]
        data = bytes.fromhex(receipt["data"][2:])
        words = ["0x" + data[i:i + 32].hex() for i in range(0, len(data), 32)]
        tx = receipt["transactionHash"]
        if tags[0] == registered:
            positions.append(tags[1])
        elif tags[0] == deposit:
            logs.append(dict(event="Deposit", tx=tx, position=tags[1], cm=tags[2],
                             index=int(words[0], 16), shares=str(int(words[2], 16)), hint=words[3]))
        elif tags[0] == transact:
            logs.append(dict(event="Transact", tx=tx, nf=tags[1:3], cm=words[:3],
                             firstIndex=int(words[3], 16), hint=words[5]))
        elif tags[0] == consolidate:
            logs.append(dict(event="Consolidate", tx=tx, nf=words[:8], cm=words[8],
                             index=int(words[9], 16), hint=words[11]))
print(json.dumps(dict(positions=positions, logs=logs)))
