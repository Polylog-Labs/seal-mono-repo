"""Replay the production proof fixtures and check each transcript boundary."""

import json
from pathlib import Path
import runpy
import unittest

api = runpy.run_path(str(Path(__file__).with_name("inventory-withdraw-transcript.py")))


class DirectTranscript(unittest.TestCase):
    def setUp(self):
        name = "transact-withdraw"
        self.constants, self.tables = api["load_profile"](name)
        path = api["CONTRACTS"] / f"test/fixtures/seal/{name}-p100t.json"
        self.fixture = json.loads(path.read_bytes())
        self.data = bytearray.fromhex(self.fixture["calldata"][2:])

    def replay(self):
        return api["replay"](self.fixture, self.constants, self.tables, self.data)

    def test_all_direct_proofs(self):
        for name, size, count, width, rounds in (
            ("transact-withdraw", 79456, 646, 604, 3),
            ("transact-transfer", 79264, 646, 604, 3),
            ("consolidate-three", 83740, 682, 672, 4),
            ("consolidate-eight", 86428, 682, 672, 4),
        ):
            with self.subTest(name=name):
                report = api["report"](name)
                ranges = report["ranges"]
                self.assertEqual(len(ranges), count)
                self.assertEqual(report["proof_bytes"], size)
                self.assertEqual(ranges[0]["start"], 0)
                self.assertEqual(ranges[-1]["end"], size)
                self.assertEqual(sum(r["length"] for r in ranges), size)
                transcript = report["transcript"]
                self.assertEqual(len(transcript["challenges"]), 3 + rounds)
                self.assertEqual(transcript["flushes"][0]["input_bytes"], width)
                self.assertEqual(transcript["challenges"]["alpha"]["remaining"], 3)
                self.assertEqual(len(transcript["indices"]), 17)

    def test_changed_observations_fail_at_next_challenge(self):
        for pos, name in ((0, "alpha"), (32, "zeta"), (64, "zeta"),
                          (96, "alphaPcs"), (self.constants["CD_FRI_COMMITS"], "beta0"),
                          (self.constants["CD_FINAL_POLY"], "grinding check")):
            with self.subTest(pos=pos), self.assertRaisesRegex(ValueError, name):
                self.data[pos] ^= 1
                try:
                    self.replay()
                finally:
                    self.data[pos] ^= 1

    def test_public_input_is_canonical(self):
        self.fixture["pv"][0] += 1
        with self.assertRaisesRegex(ValueError, "alpha differs"):
            self.replay()
        self.fixture["pv"][0] = self.constants["P"]
        with self.assertRaisesRegex(ValueError, "noncanonical public"):
            self.replay()

    def test_no_unchecked_fixture_indices(self):
        self.fixture["indices"][0] ^= 1
        with self.assertRaisesRegex(ValueError, "drawn query indices"):
            self.replay()

    def test_partition_rejects_drift_and_truncation(self):
        indices = self.fixture["indices"]
        for size in (len(self.data) - 1, len(self.data) + 1):
            with self.assertRaisesRegex(ValueError, "inventory ends"):
                api["inventory"](self.constants, indices, size)
        self.constants["CD_OPENED"] += 4
        with self.assertRaisesRegex(ValueError, "CD_OPENED"):
            api["inventory"](self.constants, indices, len(self.data))


if __name__ == "__main__":
    unittest.main()
