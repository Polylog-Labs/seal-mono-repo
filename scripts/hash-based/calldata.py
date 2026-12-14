#!/usr/bin/env python3
"""ABI calldata of SealPool and its adapters from `seal-stark transact` proof files (scripts/e2e.sh).

  calldata.py transact PROOF.json [RECIPIENT]       SealPool.transact (recipient overridable)
  calldata.py fill SEL PROOF.json W0,...,W9 [PROOF.json W0,...,W9 ...]
                                                    IntentAdapter.fill(intents, "")
  calldata.py settle SEL MAKER.json TAKER.json MAKER_NOTE TAKER_NOTE DEADLINE NONCE
  calldata.py rpc FROM TO VALUE GAS DATA_FILE [call] eth_sendTransaction (or eth_call) body

SEL is the 4-byte selector from `cast sig` (Python has no keccak). Proofs exceed the 128 KB
per-argument limit of Linux, so calldata goes through files and JSON-RPC, not argv.
"""
import json
import sys


def word(x):
    if isinstance(x, str):
        x = int(x, 16) if x.startswith("0x") else int(x)
    return x.to_bytes(32, "big")


def dyn_bytes(b):
    return word(len(b)) + b + bytes(-len(b) % 32)


def load(path):
    return json.load(open(path))


def proof_bytes(p):
    return bytes.fromhex(p["proof"][2:])


def transact(p, recipient=None):
    if p["method"] != "transact":
        sys.exit("not a plain transact proof (action hash set)")
    data = bytes.fromhex(p["calldata"][2:])
    if recipient:
        # selector, offset, pv[124], then recipient (word 125 of the head).
        at = 4 + 32 * (1 + len(p["pv"]))
        data = data[:at] + word(recipient) + data[at + 32:]
    return data


def intent(p, terms):
    words = terms.split(",")
    assert len(words) == 10
    return b"".join(map(word, words)) + word((13 + len(p["pv"])) * 32) + b"".join(map(word, p["pv"])) \
        + word(p["memoHash"]) + word(p["hint"]) + dyn_bytes(proof_bytes(p))


def fill(sel, pairs):
    """`pairs`: (proof, terms) per intent, filled in this order in one call."""
    items = [intent(p, t) for p, t in pairs]
    heads, at = b"", 32 * len(items)
    for item in items:
        heads += word(at)
        at += len(item)
    array = word(len(items)) + heads + b"".join(items)
    return bytes.fromhex(sel[2:]) + word(64) + word(64 + len(array)) + array + word(0)


def leg(p):
    return word((5 + len(p["pv"])) * 32) + b"".join(map(word, p["pv"])) + word(p["relayer"]) + word(p["fee"]) \
        + word(p["memoHash"]) + word(p["hint"]) + dyn_bytes(proof_bytes(p))


def settle(sel, maker, taker, maker_note, taker_note, deadline, nonce):
    m, t = leg(maker), leg(taker)
    head = word(6 * 32) + word(6 * 32 + len(m)) + word(maker_note) + word(taker_note) \
        + word(deadline) + word(nonce)
    return bytes.fromhex(sel[2:]) + head + m + t


def main():
    cmd, a = sys.argv[1], sys.argv[2:]
    if cmd == "rpc":
        frm, to, value, gas, path = a[:5]
        tx = {"from": frm, "to": to, "value": hex(int(value)), "gas": hex(int(gas)),
              "data": open(path).read().strip()}
        if a[5:] == ["call"]:
            body = {"method": "eth_call", "params": [tx, "latest"]}
        else:
            body = {"method": "eth_sendTransaction", "params": [tx]}
        print(json.dumps({"jsonrpc": "2.0", "id": 1, **body}))
        return
    if cmd == "transact":
        data = transact(load(a[0]), a[1] if len(a) > 1 else None)
    elif cmd == "fill":
        rest = a[1:]
        if not rest or len(rest) % 2:
            sys.exit("fill SEL PROOF.json TERMS [PROOF.json TERMS ...]")
        data = fill(a[0], [(load(rest[k]), rest[k + 1]) for k in range(0, len(rest), 2)])
    elif cmd == "settle":
        data = settle(a[0], load(a[1]), load(a[2]), *a[3:7])
    else:
        sys.exit(f"unknown command {cmd}")
    print("0x" + data.hex())


if __name__ == "__main__":
    main()
