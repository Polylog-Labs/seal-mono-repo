"""Local checks for the public Sepolia deployment journal."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "audit", Path(__file__).with_name("audit-sepolia-runtime.py")
)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class SepoliaReceipts(unittest.TestCase):
    def setUp(self):
        self.tx = dict(step="Verifier", block=10, blockHash="block", hash="tx",
                       address="0xAb", gasUsed="100")
        self.journal = dict(deployer="0xCd", transactions=[self.tx],
                            contracts=[dict(name=name, hash="tx", block=10)
                                       for name in ["Verifier", "Constraints"]])
        self.receipt = {
            "transactionHash": "tx", "status": "0x1", "blockNumber": "0xa",
            "blockHash": "block", "gasUsed": "0x64", "from": "0xcd",
            "contractAddress": "0xab",
        }

    def check(self, receipt, height=10):
        with patch.object(audit, "rpc", return_value=[receipt]) as rpc:
            checks = audit.transaction_checks(self.journal, height)
        rpc.assert_called_once_with([("eth_getTransactionReceipt", ["tx"])])
        return checks[0]["status"]

    def test_creation_with_nested_contract_and_setup_call(self):
        self.assertEqual(self.check(self.receipt), "matched")
        self.journal["contracts"] = []
        self.tx.pop("address")
        self.assertEqual(self.check(self.receipt), "mismatch")
        self.assertEqual(self.check(dict(self.receipt, contractAddress=None)), "matched")

    def test_missing_changed_or_unfinalized_receipts(self):
        for receipt in [None, {"code": -1}]:
            self.assertEqual(self.check(receipt), "missing evidence")
        for key in self.receipt:
            with self.subTest(key=key):
                self.assertEqual(self.check({**self.receipt, key: "0x0"}), "mismatch")
        self.assertEqual(self.check(self.receipt, 9), "mismatch")

    def test_duplicate_or_unrecorded_creation(self):
        self.journal["transactions"].append(self.tx)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            audit.transaction_checks(self.journal, 10)
        self.journal["transactions"].pop()
        self.journal["contracts"][1]["hash"] = "other"
        with self.assertRaisesRegex(ValueError, "missing creation"):
            audit.transaction_checks(self.journal, 10)


if __name__ == "__main__":
    unittest.main()
