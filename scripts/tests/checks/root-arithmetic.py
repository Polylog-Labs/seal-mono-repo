"""Compare the 16-slot verifier's generated interpreter with ordinary field arithmetic.

Run just test-root-arithmetic after building the contracts. Four fixed patterns and
twelve seeded examples exercise each table independently. This checks the arithmetic
in the generated functions, not the transcript or the full verifier.
"""

import json
import os
import re
import subprocess
from hashlib import sha256
from pathlib import Path
from struct import iter_unpack
from tempfile import TemporaryDirectory

P = 2_130_706_433
ZERO = (0,) * 5
ROOT = Path(__file__).resolve().parents[3]
VERIFIERS = ROOT / "seal-pool/packages/contracts/src/contracts/seal/verifiers"
SEED = os.environ.get("SEAL_TEST_SEED", "root-arithmetic-v1")


def product(x, y):
    """Multiply ordinary polynomials and divide by X^5 + X^2 - 1."""
    z = [0] * 9
    for i, a in enumerate(x):
        for j, b in enumerate(y):
            z[i + j] += a * b
    for i in range(8, 4, -1):
        z[i - 5] += z[i]
        z[i - 3] -= z[i]
    return tuple(a % P for a in z[:5])


def encode(values):
    return b"".join(
        sum(a << (51 * i) for i, a in enumerate(value)).to_bytes(32, "big")
        for value in values
    )


def evaluate(program, values, coefficients, zero_slot):
    """Execute the instructions in this key without using packed arithmetic."""
    v = values.copy()
    acc = ZERO
    words = iter(iter_unpack(">Q", program))
    for (word,) in words:
        op = word >> 56
        dst, a, b = ((word >> shift) & 0xFFFF for shift in (40, 24, 8))
        if op == 9:  # LIN. Two (register, coefficient) pairs per 8-byte word.
            terms = []
            for _ in range((a + 1) // 2):
                (pair,) = next(words)
                for shift in (32, 0):
                    slot = (pair >> (shift + 16)) & 0xFFFF
                    weight = (pair >> shift) & 0xFFFF
                    terms.append((slot, weight))
            if a % 2:
                assert terms.pop() == (zero_slot, 0)
            v[dst] = tuple(
                sum(v[s][i] * coefficients[c] for s, c in terms) % P
                for i in range(5)
            )
        elif op in (1, 2):  # ADD, SUB
            sign = 1 if op == 1 else -1
            v[dst] = tuple((x + sign * y) % P for x, y in zip(v[a], v[b]))
        elif op == 3:  # MUL
            v[dst] = product(v[a], v[b])
        elif op == 6:  # FOLD
            acc = tuple((x + y) % P for x, y in zip(acc, product(v[a], v[b])))
        else:
            raise ValueError(f"Unexpected opcode in root key: {op}")
    assert v[zero_slot] == ZERO
    return sha256(encode([acc, *v])).hexdigest()


def sample(case, slot):
    if case == 0:
        return ZERO
    if case == 1:
        return (P - 1,) * 5
    if case == 2:
        return tuple(int(slot % 5 == i) for i in range(5))
    if case == 3:
        return tuple(P - 1 if slot % 2 == i % 2 else 0 for i in range(5))
    digest = sha256(f"{SEED}/{case}/{slot}".encode()).digest()
    return tuple(int.from_bytes(digest[i:i + 6], "big") % P for i in range(0, 30, 6))


def procedure(source, name):
    """Copy a complete Yul function from the generated verifier."""
    start = source.index(f"function {name}(")
    end = source.index("{", start) + 1
    depth = 1
    while depth:
        depth += (source[end] == "{") - (source[end] == "}")
        end += 1
    return source[start:end]


def write_suite(directory):
    verifier = (VERIFIERS / "RootVerifierTransact16P100.sol").read_text()
    generated = VERIFIERS / "generated"
    constants = (generated / "RootTransact16P100Constants.sol").read_text()
    tables = (generated / "RootTransact16P100Data.sol").read_text()
    chunks = re.findall(r'bytes memory d = hex"00([0-9a-f]+)";', tables)
    assert len(chunks) == 3
    data = bytes.fromhex("".join(chunks))

    def constant(name):
        (value,) = re.findall(
            rf"uint256 (?:internal )?constant {name} = (0x[a-f0-9]+|[0-9]+);",
            verifier + constants,
        )
        return int(value, 0)

    def read(name, fmt):
        offset = constant("D_" + name)
        size = constant("D_" + name + "_LEN")
        return iter_unpack(fmt, data[offset:offset + size])

    assert constant("P") == P
    n = constant("V_LEN")
    # compile.rs reserves one zero after the three selectors for each table.
    zero_slot = constant("V_APOW") - 1
    coefficients = [c for (c,) in read("COEF", ">I")]
    bounds = [(row[5], row[6]) for row in read("TAB", ">8I")]
    assert len(bounds) == constant("NUM_TABLES") == 6
    assert zero_slot == constant("V_SEL") + 3 * len(bounds)
    assert bounds[0][0] == constant("D_PROG")
    assert bounds[-1][1] == constant("D_PROG") + constant("D_PROG_LEN")
    assert all(a[1] == b[0] for a, b in zip(bounds, bounds[1:]))

    # Compile the generated functions together. For each table, reset V, run
    # the interpreter, then hash the accumulator and every register with SHA-256.
    names = "M_V M_DATA D_COEF P EF_L1 EF_PL EF_K32 EF_OFF LIN_EVEN LIN_ODD LIN_MASK"
    functions = "vp ef_red ef_add ef_sub ef_mul wide_red interp"
    lines = [
        "// SPDX-License-Identifier: UNLICENSED",
        "pragma solidity 0.8.36;",
        "contract Tables {",
    ]
    lines += [f"uint256 constant {k} = {constant(k)};" for k in names.split()]
    lines += ["fallback() external { assembly {", "function fail(x) { revert(0, 0) }"]
    lines += [procedure(verifier, name) for name in functions.split()]
    lines.append(f"calldatacopy(M_DATA, {n * 32}, {len(data)})")
    for i, (start, end) in enumerate(bounds):
        lines.append(f"""{{
            calldatacopy(M_V, 0, {n * 32})
            let acc := interp(add(M_DATA, {start}), add(M_DATA, {end}))
            let dst := sub(M_V, 32)
            mstore(dst, acc)
            if iszero(staticcall(gas(), 2, dst, {32 * (n + 1)}, {32 * i}, 32)) {{ revert(0, 0) }}
        }}""")
    lines.append("""
            return(0, 192)
        } } }
        interface Vm { function readFileBinary(string calldata) external view returns (bytes memory); }
        contract RootArithmeticTest {
            Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
            Tables tables = new Tables();
            function evaluate(string memory path) private view returns (bytes32[6] memory) {
                (bool success, bytes memory out) = address(tables).staticcall(vm.readFileBinary(path));
                require(success && out.length == 192, "interpreter failed");
                return abi.decode(out, (bytes32[6]));
            }
    """)
    for case in range(16):
        values = [sample(case, slot) for slot in range(n)]
        values[zero_slot] = ZERO
        path = f"inputs/{case}.bin"
        (directory / path).write_bytes(encode(values) + data)
        lines.append(f'function test_table_{case}() public view {{ bytes32[6] memory r = evaluate("{path}");')
        for i, (start, end) in enumerate(bounds):
            digest = evaluate(data[start:end], values, coefficients, zero_slot)
            lines.append(f'require(r[{i}] == 0x{digest}, "case {case}, table {i}");')
        lines.append("}")
    lines.append("}")
    (directory / "test/RootArithmetic.t.sol").write_text("\n".join(lines))


def main():
    if not __debug__:
        raise SystemExit("Run without Python optimization")
    print(f"SEAL_TEST_SEED={SEED}", flush=True)
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        (work / "inputs").mkdir()
        (work / "test").mkdir()
        (work / "foundry.toml").write_text("""[profile.default]
solc_version = "0.8.36"
evm_version = "cancun"
via_ir = true
optimizer = true
optimizer_runs = 2700
fs_permissions = [{access = "read", path = "./inputs"}]
""")
        write_suite(work)
        result = subprocess.run(
            ["forge", "test", "--offline", "--threads", "1", "--json"],
            cwd=work, stdout=subprocess.PIPE, text=True,
        )
        if result.returncode:
            print(result.stdout)
            result.check_returncode()
        (suite,) = json.loads(result.stdout).values()
        tests = suite["test_results"]
        assert len(tests) == 16, f"Expected 16 tests, ran {len(tests)}"
        for name, test in tests.items():
            assert test["status"] == "Success", (name, test.get("reason"))
    print("All six root table programs match in 16 cases (96 comparisons).")


if __name__ == "__main__":
    main()
