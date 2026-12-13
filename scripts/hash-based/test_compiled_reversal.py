"""Check the runtime slice boundaries and replay the three forms in Geth."""
import os
import subprocess
import unittest

from compiled_reversal import (
    PREFIX, PROFILES, RETURN, candidate_artifact, extract, verify_artifact_sources,
)


def runtime(code, **kwargs):
    return {"object": "0x" + code.hex(), **kwargs}


class Boundaries(unittest.TestCase):
    # The prefix has seven instructions, with two PUSH1 immediates.
    def test_push_immediate_is_not_a_second_block(self):
        block = PREFIX + RETURN
        embedded = bytes([0x5F + len(block)]) + block
        self.assertEqual(extract(runtime(embedded + block), 7, 1), (PREFIX, [len(embedded)]))

    def test_missing_or_incomplete_block(self):
        with self.assertRaisesRegex(ValueError, "Expected"):
            extract(runtime(b""), 7, 1)
        with self.assertRaisesRegex(ValueError, "Unexpected end"):
            extract(runtime(PREFIX + RETURN[:1]), 7, 1)

    def test_same_number_of_steps_but_different_bytes(self):
        code = PREFIX + b"\x16" + RETURN + PREFIX + b"\x17" + RETURN
        with self.assertRaisesRegex(ValueError, "identical"):
            extract(runtime(code), 8, 2)

    def test_immutable_ends_at_start_or_overlaps(self):
        code = b"\x60\x00" + PREFIX + RETURN
        refs = {"1": [{"start": 1, "length": 1}]}
        self.assertEqual(extract(runtime(code, immutableReferences=refs), 7, 1), (PREFIX, [2]))
        refs["1"][0]["length"] = 2
        with self.assertRaisesRegex(ValueError, "Immutable"):
            extract(runtime(code, immutableReferences=refs), 7, 1)


def execute(evm, fragment, words):
    # Keep one sentinel below the input throughout. Store each result and
    # the sentinel in ascending order, then ask the local EVM for those bytes.
    code = bytearray.fromhex("60ab")
    for index, word in enumerate(words):
        code += b"\x7f" + word.to_bytes(32, "big") + fragment
        code += b"\x61" + (32 * index).to_bytes(2, "big") + b"\x52"
    end = 32 * len(words)
    code += b"\x61" + end.to_bytes(2, "big") + b"\x52"
    code += b"\x61" + (end + 32).to_bytes(2, "big") + b"\x5f\xf3"
    output = subprocess.check_output([evm, "run", "0x" + code.hex()], text=True).strip()
    return bytes.fromhex(output.removeprefix("0x"))


@unittest.skipUnless(os.environ.get("SEAL_GETH_EVM"), "set SEAL_GETH_EVM to Geth's evm executable")
class Geth(unittest.TestCase):
    def test_compiled_indices(self):
        words = [0, (1 << 256) - 1, 0xFEDCBA98, 0x13579BDF]
        words += [1 << bit for bit in range(256)]
        for name, contract, steps, copies in PROFILES:
            with self.subTest(profile=name):
                artifact = candidate_artifact(contract)
                verify_artifact_sources(artifact)
                block, _ = extract(artifact["deployedBytecode"], steps, copies)
                bits = {"transact": 19, "consolidate": 20, "root": 32}[name]
                for i in range(0, len(words), 64):
                    batch = words[i:i + 64]
                    expected = [int(f"{value:0256b}"[-bits:][::-1], 2) for value in batch]
                    data = execute(os.environ["SEAL_GETH_EVM"], block, batch)
                    self.assertEqual(data, b"".join(n.to_bytes(32, "big") for n in [*expected, 0xAB]))


if __name__ == "__main__":
    unittest.main()
