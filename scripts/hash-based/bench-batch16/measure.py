"""Meter 8/16-slot settlement in temporary Foundry projects using the recovery-hint contracts."""
import argparse
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
METRIC = re.compile(r"pool execution, insert execution, slot calldata (\d+) (\d+) (\d+)")
CASE = re.compile(r"\[PASS\] test_(\w+)\(\)")


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError(f"expected exactly one match for {old!r}; check the contract revision")
    return source.replace(old, new)


def specialize(source, slots):
    return (source.replace("[608]", f"[{slots * 76}]")
            .replace("BatchSlot[8]", f"BatchSlot[{slots}]")
            .replace("BATCH_SLOTS = 8", f"BATCH_SLOTS = {slots}")
            .replace("BATCH_PV = 608", f"BATCH_PV = {slots * 76}")
            .replace("bytes32[16] memory seen", f"bytes32[{2 * slots}] memory seen"))


def bench_project(contracts, directory, slots, packed, strict, grouped, fast_digest, full=False):
    shutil.copytree(contracts / "src", directory / "src")
    for name in ("foundry.toml", "remappings.txt"):
        shutil.copy2(contracts / name, directory)
    (directory / "lib").symlink_to(contracts / "lib", target_is_directory=True)
    tests = directory / "test"
    tests.mkdir()
    shutil.copy2(contracts / "test/SealPoolBase.sol", tests)
    shutil.copytree(contracts / "test/mocks", tests / "mocks")

    path = directory / "src/SealPool.sol"
    pool = path.read_text()
    # The meter exposes the internal settlement call. Remove its production caller in
    # the temporary copy so the packed variant can specialize the input representation.
    start = pool.index("    function submitBatch(")
    end = pool.index("    /// @dev The slots of a verified batch", start)
    pool = pool[:start] + pool[end:]
    pool = replace_once(pool, "returns (uint256 settled, uint256 skipped)\n",
                        "returns (uint256 settled, uint256 skipped, uint256 insertGas)\n")
    line = "            uint256 first = _insertOutputs(pv);"
    pool = replace_once(pool, line, "            uint256 insertStart = gasleft();\n" + line +
                        "\n            insertGas += insertStart - gasleft();")
    if strict:
        # All enabled slots in the benchmark are valid. On the atomic path the
        # spent map catches cross-slot duplicates, and any failure rolls back the batch.
        pool = replace_once(pool, "        bytes32[16] memory seen;\n        uint256 nSeen;\n", "")
        start = pool.index("            for (uint256 j = 0; j < nSeen;")
        end = pool.index("            uint256 shares =", start)
        pool = pool[:start] + pool[end:]
        start = pool.index("            if (reason != 0) {")
        end = pool.index("            nullifierSpent[nf0] = true;", start)
        pool = pool[:start] + "            require(reason == 0);\n" + pool[end:]
    if packed:
        start = pool.index("    function _batchSlot(")
        end = pool.index("    ///", start)
        pool = pool[:start] + (HERE / ("PackedSlot4.sol.in" if grouped else "PackedSlot.sol.in")).read_text() + pool[end:]
        pool = replace_once(pool, "_settleBatch(uint256[608] calldata v", "_settleBatch(bytes calldata v")
        pool = replace_once(pool, "uint256[76] calldata pv = _batchSlot", "uint256[76] memory pv = _batchSlot")
        pool = replace_once(pool, "_insertOutputs(uint256[76] calldata", "_insertOutputs(uint256[76] memory")
        # The production library's Solidity index operations are identical in memory.
        pv = directory / "src/TransactPV.sol"
        lib = pv.read_text().replace("uint256[N] calldata", "uint256[N] memory")
        if fast_digest:
            start = lib.index("    function _digest(")
            end = lib.index("    function _put(", start)
            lib = lib[:start] + (HERE / "Digest.sol.in").read_text() + lib[end:]
        if full:
            start = lib.index("    function ctxMatches(")
            end = lib.index("    /// The public `refund` bit", start)
            lib = lib[:start] + (HERE / "Context.sol.in").read_text() + lib[end:]
            pool = replace_once(pool, "_settleBatch(bytes calldata v, BatchSlot[8] calldata slots)",
                                "_settleBatch(bytes calldata v, BatchSlot[8] calldata slots, uint16 enabled)")
            pool = replace_once(pool, "            uint256 rootAt = rootTime[TransactPV.root(pv)];",
                                "            if ((enabled >> s) & 1 == 0) continue;\n"
                                "            uint256 rootAt = rootTime[TransactPV.root(pv)];")
            pool = replace_once(pool, "if (rootAt == 0) continue;", "require(rootAt != 0);")
        pv.write_text(lib)
        pool = replace_once(pool, "_batchSlot(bytes calldata v, uint256 s) private",
                            "_batchSlot(bytes calldata v, uint256 s) internal")
    path.write_text(specialize(pool, slots))

    source = (contracts / "test/SealPoolBatch.t.sol").read_text()
    harness = source[:source.index("contract RejectingPayee")]
    harness = replace_once(harness, "returns (uint256 settled, uint256 skipped)",
                           "returns (uint256 settled, uint256 skipped, uint256 insertGas, bytes32 digest)")
    statement = "(digest,) = batchStatement(v);"
    if packed:
        harness = replace_once(harness, "settle(uint256[608] calldata v", "settle(bytes calldata v")
        statement = f"require(v.length == {slots * 76 * 4}); digest = keccak256(v);"
        harness = harness.rstrip().removesuffix("}") + """
    function decoded(bytes calldata v, uint256 s) external pure returns (uint256[76] memory) {
        return _batchSlot(v, s);
    }
}
"""
    harness = replace_once(harness, "return _settleBatch(v, slots);",
                           statement + "\n        (settled, skipped, insertGas) = _settleBatch(v, slots);")

    if full:
        harness = replace_once(harness, "settle(bytes calldata v, BatchSlot[8] calldata slots)",
                               "settle(bytes calldata v, BatchSlot[8] calldata slots, uint16 enabled)")
        harness = replace_once(harness, "_settleBatch(v, slots);", "_settleBatch(v, slots, enabled);")
    setup = source[source.index("contract SealPoolBatchRulesTest"):source.index("    function empty()")]
    start = setup.index("        h.deposit{ value:")
    end = setup.index("        vm.stopPrank();", start)
    setup = setup[:start] + """        for(uint256 i; i < 9; ++i)
            h.deposit{ value: 0.1 ether }(address(0), 0.1 ether, digest(nonce++), 0);
""" + setup[end:]
    setup = replace_once(setup, 'keccak256("memo"),\n            bytes32(0),',
                         "bytes32(s + 1),\n            keccak256(abi.encode(s)),")
    cases = (HERE / "Cases.sol.in").read_text().replace("COUNT", str(slots))
    if packed:
        cases = cases.rstrip().removesuffix("}") + (HERE / "DecodeChecks.sol.in").read_text()
    if full:
        cases = cases.replace("    function test_transfers()",
                              "    function test_eight_enabled() public { measure(5); }\n"
                              "    function test_transfers()")
        cases = cases.replace("mix >= 3 &&", "(mix == 3 || mix == 4) &&")
        cases = cases.replace("(WIRE_VALUES, m)", "(WIRE_VALUES, m, mix == 5 ? uint16(255) : type(uint16).max)")
        cases = cases.replace("require(settled == 16);", "require(settled == (mix == 5 ? 8 : 16));")
    cases = cases.replace("WIRE_VALUES", "montgomery(v)" if packed else "v")
    (tests / "Budget.t.sol").write_text(specialize(harness + setup + cases, slots))


def run(contracts, receipt, only):
    results = {}
    for label, slots, packed, strict, grouped, fast_digest in (
            ("anchor", 8, False, False, False, False), ("wide", 16, False, False, False, False),
            ("packed", 16, True, False, False, False), ("packed-atomic", 16, True, True, False, False),
            ("packed-atomic-grouped", 16, True, True, True, False),
            ("packed-atomic-grouped-digests", 16, True, True, True, True),
            ("context-bitmap", 16, True, True, True, True)):
        if only and label not in ("anchor", only):
            continue
        full = label == "context-bitmap"
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            bench_project(contracts, directory, slots, packed, strict, grouped, fast_digest, full)
            log = subprocess.run(["forge", "test", "--match-contract", "SealPoolBatchRulesTest", "-vv"],
                                 cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            if log.returncode:
                raise RuntimeError(log.stdout)
            cases = [case for case in CASE.findall(log.stdout) if not case.startswith("decode")]
            metrics = METRIC.findall(log.stdout)
            if len(cases) != (6 if full else 5) or len(metrics) != len(cases):
                raise ValueError(log.stdout)
            for case, raw in zip(cases, metrics):
                exec_gas, inserts, calldata = map(int, raw)
                results[label, case] = exec_gas + calldata
                if label != "anchor":
                    anchor = results["anchor", "withdraw_distinct"]
                    estimate = receipt - anchor + exec_gas + calldata - inserts + 47_000
                    print(label, case, exec_gas, inserts, calldata, estimate, flush=True)
                else:
                    print(label, case, exec_gas, inserts, calldata, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("contracts", type=Path, help="contracts directory with the issue #28 BatchSlot hint")
    parser.add_argument("--receipt", type=int, required=True, help="matched 8-withdraw Anvil receipt gas")
    parser.add_argument("--only", choices=["wide", "packed", "packed-atomic", "packed-atomic-grouped",
                                          "packed-atomic-grouped-digests", "context-bitmap"])
    args = parser.parse_args()
    run(args.contracts.resolve(), args.receipt, args.only)
