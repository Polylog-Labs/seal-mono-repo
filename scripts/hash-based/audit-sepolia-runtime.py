"""Compare the Sepolia runtime pins and rebuilt candidate at a finalized block."""

import hashlib
import json
import os
import subprocess
import sys

from compiled_runtime import CONTRACTS, ROOT, candidate_artifact, cast, compiled_runtime, read_json

SEPOLIA = ROOT / "config/sepolia"
LOCAL_EVM = "http://127.0.0.1:18545"


def rpc(calls):
    requests = [dict(jsonrpc="2.0", id=i, method=method, params=params)
                for i, (method, params) in enumerate(calls)]
    reply = subprocess.run(
        ["curl", "--fail", "--silent", "--max-time", "40",
         "-H", "Content-Type: application/json", "--data-binary", "@-",
         os.environ["ETHEREUM_SEPOLIA_RPC"]],
        input=json.dumps(requests), text=True, capture_output=True,
    )
    if reply.returncode:
        raise RuntimeError(f"Sepolia RPC transport failed (curl exit {reply.returncode})")
    responses = sorted(json.loads(reply.stdout), key=lambda msg: msg["id"])
    if [msg["id"] for msg in responses] != list(range(len(calls))):
        raise ValueError("unexpected JSON-RPC response IDs")
    return [msg.get("result", msg.get("error")) for msg in responses]


def registry(journal, app, relayer, profile):
    entries = {item["address"].lower(): dict(
        name=item["name"], address=item["address"], pin=item["codeHash"],
        expected_bytes=item["runtimeBytes"],
    ) for item in journal["contracts"]}
    solver = profile["solver"]
    extras = {
        solver["swapRouter"].lower(): "Swap router",
        solver["quoter"].lower(): "Swap quoter",
        solver["mockMarket"]["router"].lower(): "Mock market router",
        solver["mockMarket"]["quoter"].lower(): "Mock market quoter",
    }
    for i, address in enumerate(profile["mockMarketPools"], start=1):
        extras[address.lower()] = f"Extra allowed target {i}"
    for config in (app, relayer):
        for address, pin in config["codeHashes"].items():
            key = address.lower()
            entry = entries.setdefault(
                key, dict(name=extras.get(key, address), address=address, pin=pin, expected_bytes=None),
            )
            if entry["pin"] != pin:
                raise ValueError(f"{address}: configuration and journal pins disagree")
    return list(entries.values())


def staging_immutables(journal, config, profile):
    addresses = {item["name"]: item["address"] for item in journal["contracts"]}
    pool = config["pool"]
    deposit = addresses["DepositAdapter"]
    domain = cast("keccak", cast(
        "abi-encode", "f(bytes32,bytes32,bytes32,uint256,address)",
        cast("keccak", "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
        cast("keccak", "Seal Deposit"), cast("keccak", "1"), journal["chainId"], deposit,
    ))
    immutables = {
        name: {"pool": pool}
        for name in ("RfqAdapter", "ConvertAdapter")
    }
    immutables.update({
        "CallAdapter": dict(pool=pool, factory=addresses["CallAdapter"]),
        "IntentAdapter": dict(pool=pool, POOL_MANAGER=config["poolManager"]),
        "DepositAdapter": dict(pool=pool, cachedChainId=journal["chainId"], cachedDomainSeparator=domain),
        "SealDepositAddressFactory": dict(pool=pool, implementation=config["depositAddressImplementation"]),
        "SealDepositAddress": dict(pool=pool, factory=config["depositAddressFactory"],
                                   self=config["depositAddressImplementation"]),
        "SealRouteSolver": dict(adapter=config["intentAdapter"]),
        "RfqCalldata": dict(adapter=config["rfqAdapter"]),
        "SealPool": dict(verifier=config["transactVerifier"], hasher=config["hasher"],
                         aavePool=config["aavePool"], weth=config["weth"], rootVerifier=config["rootVerifier"],
                         consolidateVerifier=config["consolidateVerifier"], POOL_MANAGER=config["poolManager"]),
        "BatchSettlement": dict(aggregateVerifier=config["aggregateVerifier"]),
        "RootVerifierTransact16P100": {
            f"DATA{i}": addresses[f"RootTransact16P100Data{i}"] for i in range(3)
        },
        "SepoliaAaveV3": dict(admin=journal["deployer"], addressesProvider=profile["mockAave"]["addressesProvider"],
                              faucet=profile["mockAave"]["faucet"]),
    })
    for prefix in ("Transact", "Consolidate"):
        data = addresses[f"{prefix}P100TData"]
        ood = addresses[f"{prefix}ConstraintsP100T"]
        immutables[f"{prefix}VerifierP100T"] = dict(DATA=data, OOD=ood)
        immutables[f"{prefix}ConstraintsP100T"] = dict(DATA=data)
    for asset in profile["assets"]:
        immutables[f"SepoliaAToken {asset['symbol']}"] = dict(
            POOL=config["aavePool"], UNDERLYING_ASSET_ADDRESS=asset["address"], decimals=asset["decimals"],
        )
    return immutables


def is_retired(name):
    return name == "RootVerifierTransactP100" or name.startswith("RootTransactP100Data")


def creation_preflight():
    pins = read_json(CONTRACTS / "deployments/profiles/sepolia-create-gas.json")
    result = []
    for name, pin in pins.items():
        entry = dict(name=name, **pin)
        if is_retired(name):
            entry["status"] = "retired"
        else:
            artifact = candidate_artifact(name)
            # The deployment script hashes the literal hex string, including 0x.
            expected = hashlib.sha256(artifact["bytecode"]["object"].encode()).hexdigest()
            entry["candidate_creation_sha256"] = expected
            entry["status"] = "matched" if expected == pin["creationSha256"] else "mismatch"
        result.append(entry)
    return result


def configuration_calls(journal, config, profile, immutables):
    pool = config["pool"]
    wrapper = config["rootVerifier"]
    calls = [
        ("pool verifier", pool, "verifier()", [], config["transactVerifier"]),
        ("pool consolidate verifier", pool, "consolidateVerifier()", [], config["consolidateVerifier"]),
        ("pool hasher", pool, "hasher()", [], config["hasher"]),
        ("pool Aave market", pool, "aavePool()", [], config["aavePool"]),
        ("pool wrapped ETH", pool, "weth()", [], config["weth"]),
        ("pool batch wrapper", pool, "rootVerifier()", [], wrapper),
        ("pool manager", pool, "POOL_MANAGER()", [], config["poolManager"]),
        ("aggregate verifier", wrapper, "aggregateVerifier()", [], config["aggregateVerifier"]),
    ]
    addresses = {item["name"]: item["address"] for item in journal["contracts"]}
    for name, getters in {
        "TransactVerifierP100T": ("DATA", "OOD"),
        "ConsolidateVerifierP100T": ("DATA", "OOD"),
        "RootVerifierTransact16P100": ("DATA0", "DATA1", "DATA2"),
        "CallAdapter": ("pool",),
        "DepositAdapter": ("pool",),
        "ConvertAdapter": ("pool",),
        "RfqAdapter": ("pool",),
        "IntentAdapter": ("pool", "POOL_MANAGER"),
        "SealDepositAddressFactory": ("pool", "implementation"),
        "SealDepositAddress": ("pool", "factory"),
        "SealRouteSolver": ("adapter",),
        "RfqCalldata": ("adapter",),
        "SepoliaAaveV3": ("admin", "addressesProvider", "faucet"),
    }.items():
        calls.extend((f"{name}.{getter}", addresses[name], f"{getter}()", [], immutables[name][getter])
                     for getter in getters)
    calls.append(("deposit domain separator", addresses["DepositAdapter"], "domainSeparator()", [],
                  immutables["DepositAdapter"]["cachedDomainSeparator"]))
    for asset in profile["assets"]:
        name = f"SepoliaAToken {asset['symbol']}"
        calls.append((f"{name} pool reserve", pool, "aTokenOf(address)", [asset["address"]], addresses[name]))
    for position in config["positions"]:
        label = f"{position['symbol']} {position['mode']} registered"
        calls.append((label, pool, "registered(uint256)", [int(position["id"], 16)], 1))
    return calls


def transaction_checks(journal, height):
    """Match the public deployment journal, including calls that did not create a contract."""
    entries = journal["transactions"]
    hashes = {tx["hash"] for tx in entries}
    if len(entries) != len(hashes) or not entries:
        raise ValueError("empty journal or duplicate transaction")
    # The two constraints and the deposit implementation are created inside another creation.
    for contract in journal["contracts"]:
        if not any(tx["hash"] == contract["hash"] and tx["block"] == contract["block"]
                   for tx in entries):
            raise ValueError(f"missing creation receipt for {contract['name']}")
    results = []
    for start in range(0, len(entries), 6):
        chunk = entries[start:start + 6]
        replies = rpc([("eth_getTransactionReceipt", [tx["hash"]]) for tx in chunk])
        for tx, receipt in zip(chunk, replies, strict=True):
            if not isinstance(receipt, dict) or "transactionHash" not in receipt:
                status = "missing evidence"
            else:
                matches = (
                    receipt["transactionHash"] == tx["hash"]
                    and int(receipt["status"], 16) == 1
                    and int(receipt["blockNumber"], 16) == tx["block"] <= height
                    and receipt["blockHash"] == tx["blockHash"]
                    and int(receipt["gasUsed"], 16) == int(tx["gasUsed"])
                    and receipt["from"].lower() == journal["deployer"].lower()
                    and (receipt.get("contractAddress") or "").lower()
                    == (tx.get("address") or "").lower()
                )
                status = "matched" if matches else "mismatch"
            results.append(dict(step=tx["step"], block=tx["block"], hash=tx["hash"], status=status))
    return results


def snapshot(block_tag):
    journal = read_json(SEPOLIA / "deployment-receipts.json")
    app = read_json(SEPOLIA / "testnet-config.json")
    relayer = read_json(SEPOLIA / "relayer-pins.json")
    profile = read_json(CONTRACTS / "deployments/profiles/position-sepolia.json")
    config = app["sealPool"]
    chain_id, block = rpc([("eth_chainId", []), ("eth_getBlockByNumber", [block_tag, False])])
    chain = int(chain_id, 16)
    if chain != 11155111 or any(doc["chainId"] != chain for doc in (journal, app, relayer, profile)):
        raise ValueError(f"unexpected chain ID {chain}")
    tag = block["number"]
    entries = registry(journal, app, relayer, profile)
    immutables = staging_immutables(journal, config, profile)

    for start in range(0, len(entries), 8):
        group = entries[start:start + 8]
        codes = rpc([("eth_getCode", [entry["address"], tag]) for entry in group])
        for entry, code in zip(group, codes, strict=True):
            if isinstance(code, str) and code.startswith("0x") and code != "0x":
                entry["chain_hash"] = cast("keccak", code)
                entry["runtime_bytes"] = (len(code) - 2) // 2
                entry["pin_status"] = (
                    "matched" if entry["pin"] == entry["chain_hash"]
                    and entry["expected_bytes"] in (None, entry["runtime_bytes"]) else "mismatch"
                )
            else:
                entry["pin_status"] = "missing evidence"
            name = entry["name"]
            if is_retired(name):
                entry["candidate_status"] = "retired"
            elif entry["expected_bytes"] is None:
                entry["candidate_status"] = "external dependency"
            else:
                try:
                    expected, settings = compiled_runtime(name, immutables.get(name, {}), LOCAL_EVM)
                    entry["candidate_hash"] = cast("keccak", expected)
                    entry["compiler"] = settings
                    entry["candidate_status"] = (
                        "missing evidence" if "chain_hash" not in entry else
                        "matched" if entry["candidate_hash"] == entry["chain_hash"] else "mismatch"
                    )
                except FileNotFoundError:
                    entry["candidate_status"] = "missing evidence"

    calls = configuration_calls(journal, config, profile, immutables)
    reads = [("eth_call", [{"to": address, "data": cast("calldata", sig, *args)}, tag])
             for _, address, sig, args, _ in calls]
    replies = []
    for start in range(0, len(reads), 8):
        replies.extend(rpc(reads[start:start + 8]))
    configuration = []
    for (label, address, sig, args, expected), result in zip(calls, replies, strict=True):
        expected_int = int(expected, 16) if isinstance(expected, str) else expected
        observed = int(result, 16) if isinstance(result, str) and len(result) == 66 else None
        configuration.append(dict(label=label, address=address, getter=sig, arguments=args,
                                  expected=expected, reply=result,
                                  status="missing evidence" if observed is None else
                                  "matched" if observed == expected_int else "mismatch"))
    transactions = transaction_checks(journal, int(tag, 16))
    if rpc([("eth_getBlockByNumber", [tag, False])])[0]["hash"] != block["hash"]:
        raise RuntimeError("block hash changed while collecting the snapshot")
    return dict(chain_id=chain, block=int(tag, 16), block_hash=block["hash"],
                runtimes=entries, configuration=configuration, creation_pins=creation_preflight(),
                transactions=transactions)


def audit_passed(report):
    runtimes = report["runtimes"]
    configuration = report["configuration"]
    creations = report["creation_pins"]
    transactions = report["transactions"]
    return bool(runtimes and configuration and creations and transactions) and (
        all(item["pin_status"] == "matched"
            and item["candidate_status"] in ("matched", "external dependency")
            for item in runtimes)
        and any(item["candidate_status"] == "matched" for item in runtimes)
        and all(item["status"] == "matched" for item in configuration + creations + transactions)
    )


if __name__ == "__main__":
    report = snapshot(sys.argv[1] if len(sys.argv) == 2 else "finalized")
    print(json.dumps(report, indent=2))
    sys.exit(0 if audit_passed(report) else 1)
