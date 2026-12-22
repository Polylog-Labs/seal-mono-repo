"""Compare the Sepolia runtime pins and rebuilt candidate at a finalized block or on a local fork."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

from compiled_runtime import CONTRACTS, ROOT, candidate_artifact, cast, compiled_runtime, read_json
from sepolia_candidate import check_endpoint, check_records

SEPOLIA = ROOT / "config/sepolia"
LOCAL_EVM = "http://127.0.0.1:18545"
RECEIPT_BATCH = 6
MAX_CALLS_PER_REQUEST = 3


def _rpc_batch(calls):
    # Some public Sepolia providers accept at most three calls per HTTP request.
    # Validate each response separately before reassembling the original order.
    responses = []
    for start in range(0, len(calls), MAX_CALLS_PER_REQUEST):
        responses.extend(_rpc_request(calls[start:start + MAX_CALLS_PER_REQUEST]))
    return responses


def _rpc_request(calls):
    requests = [dict(jsonrpc="2.0", id=i, method=method, params=params)
                for i, (method, params) in enumerate(calls)]
    reply = subprocess.run(
        ["curl", "--fail", "--silent", "--max-time", "40",
         # This audit only reads chain data. Allow bounded retries on HTTP 429.
         "--retry", "3", "--retry-max-time", "20", "--write-out", "%{stderr}%{http_code}",
         "-H", "Content-Type: application/json", "--data-binary", "@-",
         os.environ["ETHEREUM_SEPOLIA_RPC"]],
        input=json.dumps(requests), text=True, capture_output=True,
    )
    if reply.returncode:
        # Include the HTTP status for throttled reads without logging a private RPC URL.
        status = reply.stderr.strip()
        if reply.returncode == 22 and re.fullmatch(r"[45][0-9]{2}", status):
            raise RuntimeError(f"Sepolia RPC returned HTTP {status}")
        raise RuntimeError(f"Sepolia RPC transport failed (curl exit {reply.returncode})")
    messages = json.loads(reply.stdout)
    if not isinstance(messages, list) or any(
        not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0"
        or type(msg.get("id")) is not int or ("result" in msg) == ("error" in msg)
        for msg in messages
    ):
        raise ValueError("invalid JSON-RPC batch response")
    responses = sorted(messages, key=lambda msg: msg["id"])
    if [msg["id"] for msg in responses] != list(range(len(calls))):
        raise ValueError("unexpected JSON-RPC response IDs")
    return responses


def rpc(calls):
    responses = _rpc_batch(calls)
    # As in the settlement audit, allow eight reads in total. Some providers
    # intermittently return null for a whole batch of historical receipts.
    # Preserve the first non-null answer or explicit error for each request.
    for attempt, size in enumerate((RECEIPT_BATCH, 3, 2, 2, 1, 1, 1), start=1):
        missing = [
            i for i, msg in enumerate(responses)
            if calls[i][0] == "eth_getTransactionReceipt"
            and "result" in msg and msg["result"] is None
        ]
        if not missing:
            break
        time.sleep(min(attempt * 0.25, 1))
        for start in range(0, len(missing), size):
            group = missing[start:start + size]
            retry = _rpc_batch([calls[i] for i in group])
            for i, msg in zip(group, retry, strict=True):
                responses[i] = msg
    return [msg.get("result") for msg in responses]


def batched(calls, size):
    for start in range(0, len(calls), size):
        yield from rpc(calls[start:start + size])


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
    if previous := journal.get("previousDepositAddresses"):
        for role in ("factory", "implementation"):
            item = previous[role]
            extras[item["address"].lower()] = f"Previous {item['name']}"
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
        if "aave" not in asset["modes"]:
            continue
        immutables[f"SepoliaAToken {asset['symbol']}"] = dict(
            POOL=config["aavePool"], UNDERLYING_ASSET_ADDRESS=asset["address"], decimals=asset["decimals"],
        )
    return immutables


def is_retired(name):
    return name == "RootVerifierTransactP100" or name.startswith("RootTransactP100Data")


def creation_preflight(pins):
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
    if "previousDepositAddresses" in journal:
        factory = config["previousDepositAddressFactory"]
        implementation = config["previousDepositAddressImplementation"]
        calls.extend([
            ("previous factory pool", factory, "pool()", [], pool),
            ("previous factory implementation", factory, "implementation()", [], implementation),
            ("previous implementation pool", implementation, "pool()", [], pool),
            ("previous implementation factory", implementation, "factory()", [], factory),
        ])
    for asset in profile["assets"]:
        if "aave" not in asset["modes"]:
            continue
        name = f"SepoliaAToken {asset['symbol']}"
        calls.append((f"{name} pool reserve", pool, "aTokenOf(address)", [asset["address"]], addresses[name]))
    for position in config["positions"]:
        label = f"{position['symbol']} {position['mode']} registered"
        # Keep the uint256 exact when the Node release script parses the report.
        position_id = str(int(position["id"], 16))
        calls.append((label, pool, "registered(uint256)", [position_id], 1))
    return calls


def transaction_checks(journal, height):
    """Match the public deployment journal, including calls that did not create a contract."""
    entries = journal["transactions"]
    if previous := journal.get("previousDepositAddresses"):
        entries = [*entries, dict(previous["transaction"], step="Previous SealDepositAddressFactory")]
    hashes = {tx["hash"] for tx in entries}
    if len(entries) != len(hashes) or not entries:
        raise ValueError("empty journal or duplicate transaction")
    # The two constraints and the deposit implementation are created inside another creation.
    for contract in journal["contracts"]:
        if not any(tx["hash"] == contract["hash"] and tx["block"] == contract["block"]
                   for tx in entries):
            raise ValueError(f"missing creation receipt for {contract['name']}")
    # A receipt and the journal can agree on a block that is no longer canonical.
    # Fetch each height once. Include transaction hashes, without full transaction objects.
    blocks = list(dict.fromkeys(tx["block"] for tx in entries))
    receipt_calls = [("eth_getTransactionReceipt", [tx["hash"]]) for tx in entries]
    receipts = list(batched(receipt_calls, RECEIPT_BATCH))
    headers = batched([("eth_getBlockByNumber", [hex(n), False]) for n in blocks], 4)
    by_height = dict(zip(blocks, headers, strict=True))
    results = []
    for tx, receipt in zip(entries, receipts, strict=True):
        header = by_height[tx["block"]]
        if (not isinstance(receipt, dict) or "transactionHash" not in receipt
                or not isinstance(header, dict) or not isinstance(header.get("transactions"), list)
                or not header.get("hash") or not header.get("number")):
            status = "missing evidence"
        else:
            matches = (
                receipt["transactionHash"] == tx["hash"]
                and int(receipt["status"], 16) == 1
                and int(receipt["blockNumber"], 16) == tx["block"] == int(header["number"], 16)
                and tx["block"] <= height
                and receipt["blockHash"] == tx["blockHash"] == header["hash"]
                and tx["hash"] in header["transactions"]
                and int(receipt["gasUsed"], 16) == int(tx["gasUsed"])
                and receipt["from"].lower() == journal["deployer"].lower()
                and (receipt.get("contractAddress") or "").lower()
                == (tx.get("address") or "").lower()
            )
            status = "matched" if matches else "mismatch"
        results.append(dict(step=tx["step"], block=tx["block"], hash=tx["hash"], status=status))
    return results


def snapshot_id(block, tag):
    if (not isinstance(block, dict)
            or not re.fullmatch(r"0x[0-9a-fA-F]+", str(block.get("number")))
            or not re.fullmatch(r"0x[0-9a-fA-F]{64}", str(block.get("hash")))):
        raise ValueError("missing or invalid Sepolia block")
    height = int(block["number"], 16)
    if tag.startswith("0x") and int(tag, 16) != height:
        raise ValueError("Sepolia RPC returned a different block height")
    return height, block["hash"].lower()


def audit_options(args):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("block", nargs="?", help="block tag for a historical comparison")
    parser.add_argument("--run", type=Path, help="directory with the three public deployment records")
    parser.add_argument("--rehearsal", action="store_true", help="use the latest local Anvil block")
    options = parser.parse_args(args)
    if options.block and (options.run or options.rehearsal):
        parser.error("an explicit run selects its own snapshot block")
    if options.rehearsal and not options.run:
        parser.error("supply the local --run directory for a rehearsal")
    return options


def fork_origin():
    info, = rpc([("anvil_nodeInfo", [])])
    fork = info.get("forkConfig", {}) if isinstance(info, dict) else {}
    if not fork.get("forkUrl") or not fork.get("forkBlockNumber"):
        raise ValueError("expected an Anvil fork of Sepolia")
    tag = hex(int(fork["forkBlockNumber"]))
    block, = rpc([("eth_getBlockByNumber", [tag, False])])
    height, digest = snapshot_id(block, tag)
    return dict(number=height, hash=digest)


def snapshot(block_tag, *, run=SEPOLIA, rehearsal=False):
    if rehearsal and block_tag != "latest":
        raise ValueError("a rehearsal uses the latest local block")
    if not rehearsal and run != SEPOLIA and block_tag != "finalized":
        raise ValueError("a public deployment requires a finalized snapshot")
    check_endpoint(os.environ["ETHEREUM_SEPOLIA_RPC"], rehearsal)
    evm = LOCAL_EVM
    hashes = {}

    def record(path):
        raw = path.read_bytes()
        hashes[path.name] = hashlib.sha256(raw).hexdigest()
        return json.loads(raw)

    journal = record(run / "deployment-receipts.json")
    app = record(run / "testnet-config.json")
    relayer = record(run / "relayer-pins.json")
    profiles = CONTRACTS / "deployments/profiles"
    profile = record(profiles / "position-sepolia.json")
    pins = record(profiles / "sepolia-create-gas.json")
    check_records(journal, app, relayer, profile, pins)
    metadata = dict(profile="default", input_sha256=hashes, pool=journal["pool"],
                    environment="sepolia-fork" if rehearsal else "sepolia",
                    finalized=block_tag == "finalized" and not rehearsal)
    if rehearsal:
        metadata["origin"] = fork_origin()
        evm = os.environ["ETHEREUM_SEPOLIA_RPC"]
    config = app["sealPool"]
    chain_id, block = rpc([("eth_chainId", []), ("eth_getBlockByNumber", [block_tag, False])])
    chain = int(chain_id, 16)
    if chain != 11155111 or any(doc["chainId"] != chain for doc in (journal, app, relayer, profile)):
        raise ValueError(f"unexpected chain ID {chain}")
    selected = snapshot_id(block, block_tag)
    if rehearsal and any(tx["block"] <= metadata["origin"]["number"] for tx in journal["transactions"]):
        raise ValueError("rehearsal transactions must follow the fork origin")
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
                    expected, settings = compiled_runtime(
                        name, immutables.get(name, {}), evm, verify_sources=True,
                    )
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
    # Public endpoints can throttle a batch of eight contract executions.
    replies = batched(reads, 2)
    configuration = []
    for (label, address, sig, args, expected), result in zip(calls, replies, strict=True):
        expected_int = int(expected, 16) if isinstance(expected, str) else expected
        observed = int(result, 16) if isinstance(result, str) and len(result) == 66 else None
        configuration.append(dict(label=label, address=address, getter=sig, arguments=args,
                                  expected=expected, reply=result,
                                  status="missing evidence" if observed is None else
                                  "matched" if observed == expected_int else "mismatch"))
    transactions = transaction_checks(journal, selected[0])
    confirmed, = rpc([("eth_getBlockByNumber", [tag, False])])
    if snapshot_id(confirmed, tag) != selected:
        raise RuntimeError("block hash changed while collecting the snapshot")
    return dict(chain_id=chain, block=selected[0], block_hash=selected[1],
                runtimes=entries, configuration=configuration, creation_pins=creation_preflight(pins),
                transactions=transactions, **metadata)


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
    options = audit_options(sys.argv[1:])
    report = snapshot("latest" if options.rehearsal else options.block or "finalized",
                      run=options.run or SEPOLIA, rehearsal=options.rehearsal)
    print(json.dumps(report, indent=2))
    sys.exit(0 if audit_passed(report) else 1)
