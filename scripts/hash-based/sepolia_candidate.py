"""Cross-check the three public deployment records before reading Sepolia state."""

from urllib.parse import urlsplit


def check_endpoint(url, rehearsal):
    parsed = urlsplit(url)
    if rehearsal:
        if (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "::1")
                or not parsed.port or parsed.username is not None or parsed.password is not None
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            raise ValueError("use a loopback Anvil RPC for a rehearsal")
    elif parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("use an HTTPS Sepolia RPC for a finalized comparison")


def expected_positions(profile):
    assets = profile["assets"]
    weth, = (asset for asset in assets if asset["address"].lower() == profile["weth"].lower())
    # The ETH reserve uses the wrapped token. WETH itself can only be idle.
    native = dict(symbol="ETH", address="0x" + "00" * 20, decimals=18, modes=weth["modes"])
    for asset in [native, *assets]:
        for mode in asset["modes"]:
            if asset is weth and mode == "aave":
                continue
            token = asset["address"]
            position = int(token, 16) + ({"idle": 0, "aave": 1}[mode] << 160)
            yield dict(id=f"0x{position:064x}", token=token, symbol=asset["symbol"],
                       decimals=asset["decimals"], mode=mode)


def check_records(journal, app, relay, profile, pins):
    """Require a complete launch inventory even when a record is internally consistent."""
    config = app["sealPool"]
    if any(doc["chainId"] != 11155111 for doc in (journal, app, relay, profile, config)):
        raise ValueError("inconsistent Sepolia chain IDs")
    pool = journal["pool"].lower()
    if (any(doc["pool"].lower() != pool for doc in (app, config, relay))
            or app["deploymentId"] != f"sepolia-{pool}"):
        raise ValueError("wallet, relayer and journal must name the same pool")
    positions = list(expected_positions(profile))
    if config["positions"] != positions:
        raise ValueError("wallet positions differ from the Sepolia profile")

    # Every top-level creation has a named receipt. The other three
    # contracts inherit the transaction of the factory or verifier.
    nested = {
        "TransactConstraintsP100T": "TransactVerifierP100T",
        "ConsolidateConstraintsP100T": "ConsolidateVerifierP100T",
        "SealDepositAddress": "SealDepositAddressFactory",
    }
    reserves = [asset for asset in profile["assets"] if "aave" in asset["modes"]]
    mocks = {"SepoliaAaveV3"} | {f"SepoliaAToken {asset['symbol']}" for asset in reserves}
    wallet = set(pins) | set(nested)
    deployed = wallet | mocks | {"RfqCalldata"}
    steps = ((deployed - set(nested))
             | {f"Mint {a['symbol']}" for a in profile["assets"]}
             | {f"Aave reserve {a['symbol']}" for a in reserves}
             | {f"Fund {a['symbol']} interest" for a in reserves if a.get("interestBuffer")}
             | {f"Register {p['symbol']} {p['mode']}" for p in positions})
    txs = {tx["step"]: tx for tx in journal["transactions"]}
    entries = {item["name"]: item for item in journal["contracts"]}
    if len(txs) != len(journal["transactions"]) or txs.keys() != steps:
        raise ValueError("incomplete or repeated Sepolia deployment steps")
    if (len(entries) != len(journal["contracts"]) or entries.keys() != deployed
            or len({item["address"].lower() for item in entries.values()}) != len(deployed)):
        raise ValueError("incomplete or repeated Sepolia contracts")
    for name, item in entries.items():
        tx = txs[nested.get(name, name)]
        if (item["hash"] != tx["hash"] or item["block"] != tx["block"]
                or (name not in nested and item["address"].lower() != tx["address"].lower())):
            raise ValueError(f"{name} does not match its creation receipt")
    creation = txs["SealPool"]
    if (creation["address"].lower() != pool
            or creation["block"] != config["deploymentBlock"]
            or creation["block"] != config["fromBlock"]
            or app["rpcPolicy"]["checkpoint"] != dict(number=creation["block"], hash=creation["blockHash"])):
        raise ValueError("wallet checkpoint differs from pool creation")

    roles = {
        "hasher": "Poseidon1KB16",
        "transactVerifier": "TransactVerifierP100T",
        "transactStage": "TransactConstraintsP100T",
        "consolidateVerifier": "ConsolidateVerifierP100T",
        "consolidateStage": "ConsolidateConstraintsP100T",
        "aggregateVerifier": "RootVerifierTransact16P100",
        "rootVerifier": "BatchSettlement",
        "batchSettlement": "BatchSettlement",
        "aavePool": "SepoliaAaveV3",
        "intentAdapter": "IntentAdapter",
        "rfqAdapter": "RfqAdapter",
        "callAdapter": "CallAdapter",
        "depositAdapter": "DepositAdapter",
        "convertAdapter": "ConvertAdapter",
        "routeSolver": "SealRouteSolver",
        "depositAddressFactory": "SealDepositAddressFactory",
        "depositAddressImplementation": "SealDepositAddress",
    }
    for field, role in roles.items():
        if config[field].lower() != entries[role]["address"].lower():
            raise ValueError(f"{field} differs from the deployed {role}")
    if (config["weth"].lower() != profile["weth"].lower()
            or app["aavePool"].lower() != config["aavePool"].lower()):
        raise ValueError("Aave or wrapped asset differs from the deployment")

    expected = {entries[name]["address"].lower(): entries[name]["codeHash"] for name in wallet}
    # A replacement factory issues new addresses. Retain the original pair's
    # receipt and runtime pins for deposits sent to previously issued addresses.
    previous = journal.get("previousDepositAddresses")
    if previous is not None:
        factory = previous["factory"]
        implementation = previous["implementation"]
        tx = previous["transaction"]
        if (factory["name"] != "SealDepositAddressFactory"
                or implementation["name"] != "SealDepositAddress"
                or implementation["createdBy"] != factory["name"]
                or tx["step"] != factory["name"] or tx["address"] != factory["address"]
                or tx["block"] >= txs[factory["name"]]["block"]
                or any(item["block"] != tx["block"] or item["hash"] != tx["hash"]
                       for item in (factory, implementation))):
            raise ValueError("previous deposit addresses differ from their creation receipt")
        for field, item in (("previousDepositAddressFactory", factory),
                            ("previousDepositAddressImplementation", implementation)):
            address = item["address"].lower()
            if address in expected or config.get(field, "").lower() != address:
                raise ValueError(f"invalid {field}")
            expected[address] = item["codeHash"]
    elif any(key in config for key in ("previousDepositAddressFactory", "previousDepositAddressImplementation")):
        raise ValueError("previous deposit addresses require a creation receipt")
    for doc in (app, config):
        if {k.lower(): v for k, v in doc["codeHashes"].items()} != expected:
            raise ValueError("wallet runtime inventory differs from the deployment")
    rfq = entries["RfqCalldata"]
    if (relay["rfqCalldata"].lower() != rfq["address"].lower()
            or relay["solver"]["contract"].lower() != entries["SealRouteSolver"]["address"].lower()):
        raise ValueError("relayer helpers differ from the deployment")
    solver = profile["solver"]
    venues = [solver["swapRouter"], solver["quoter"], solver["mockMarket"]["router"],
              solver["mockMarket"]["quoter"], *profile["mockMarketPools"]]
    expected[rfq["address"].lower()] = rfq["codeHash"]
    relay_pins = {k.lower(): v for k, v in relay["codeHashes"].items()}
    if (relay_pins.keys() != expected.keys() | {address.lower() for address in venues}
            or not expected.items() <= relay_pins.items()):
        raise ValueError("relayer runtime inventory differs from the deployment")
