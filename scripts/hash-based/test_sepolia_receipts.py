"""Local checks for the public Sepolia deployment journal."""
import importlib.util
import json
import os
from pathlib import Path
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import call, patch


spec = importlib.util.spec_from_file_location(
    "audit", Path(__file__).with_name("audit-sepolia-runtime.py")
)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


def rpc_replies(*batches):
    return [CompletedProcess([], 0, stdout=json.dumps(batch)) for batch in batches]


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
        self.block = {"number": "0xa", "hash": "block", "transactions": ["other", "tx"]}

    def check(self, receipt, height=10):
        calls = [
            call([("eth_getTransactionReceipt", ["tx"])]),
            call([("eth_getBlockByNumber", ["0xa", False])]),
        ]
        with patch.object(audit, "rpc", side_effect=[[receipt], [self.block]]) as rpc:
            checks = audit.transaction_checks(self.journal, height)
        self.assertEqual(rpc.call_args_list, calls)
        return checks[0]["status"]

    def test_receipt_and_journal_cannot_establish_canonical_history_alone(self):
        for changed in ({"number": "0xb"}, {"hash": "replacement"},
                        {"transactions": ["a", "b"]}, {"transactions": []}):
            with self.subTest(changed=changed), patch.dict(self.block, changed):
                self.assertEqual(self.check(self.receipt), "mismatch")
        for missing in (None, {}, {"code": -1}, {"transactions": "tx"}):
            with self.subTest(missing=missing), patch.object(self, "block", missing):
                self.assertEqual(self.check(self.receipt), "missing evidence")

    def test_shared_block_is_looked_up_once_and_checked_for_each_receipt(self):
        self.journal["transactions"].append(dict(self.tx, step="Setup", hash="second"))
        second = dict(self.receipt, transactionHash="second")
        with patch.object(audit, "rpc", side_effect=[[self.receipt, second], [self.block]]) as rpc:
            checks = audit.transaction_checks(self.journal, 10)
        self.assertEqual([r["status"] for r in checks], ["matched", "mismatch"])
        self.assertEqual(rpc.call_args_list[-1], call([("eth_getBlockByNumber", ["0xa", False])]))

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

    @patch("time.sleep")
    def test_retried_receipts_still_need_the_journal_and_canonical_block(self, pause):
        def reply(result):
            return [{"jsonrpc": "2.0", "id": 0, "result": result}]

        for receipt, status in [
            (self.receipt, "matched"),
            (None, "missing evidence"),
            (dict(self.receipt, gasUsed="0x65"), "mismatch"),
            (dict(self.receipt, blockHash="replacement"), "mismatch"),
        ]:
            with self.subTest(status=status), patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                    patch.object(audit.subprocess, "run") as send:
                replies = [reply(None)] * (7 if receipt is None else 2)
                send.side_effect = rpc_replies(*replies, reply(receipt), reply(self.block))
                pause.reset_mock()
                checks = audit.transaction_checks(self.journal, 10)
                self.assertEqual(checks[0]["status"], status)
                self.assertEqual(send.call_count, len(replies) + 2)
                self.assertEqual(pause.call_count, len(replies))
                self.assertTrue(all(0 < wait.args[0] <= 1 for wait in pause.call_args_list))

    def test_duplicate_or_unrecorded_creation(self):
        self.journal["transactions"].append(self.tx)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            audit.transaction_checks(self.journal, 10)
        self.journal["transactions"].pop()
        self.journal["contracts"][1]["hash"] = "other"
        with self.assertRaisesRegex(ValueError, "missing creation"):
            audit.transaction_checks(self.journal, 10)


class SepoliaCandidate(unittest.TestCase):
    def setUp(self):
        self.inputs = [
            audit.read_json(audit.SEPOLIA / name)
            for name in ("deployment-receipts.json", "testnet-config.json", "relayer-pins.json")
        ]
        profiles = audit.CONTRACTS / "deployments/profiles"
        self.profile = audit.read_json(profiles / "position-sepolia.json")
        self.pins = audit.read_json(profiles / "sepolia-create-gas.json")

    def check(self):
        audit.check_records(*self.inputs, self.profile, self.pins)

    def test_release_build_can_be_in_a_nested_forge_directory(self):
        def build(directory, source, runs):
            path = Path(tmp) / "out" / directory / "BatchSettlement.sol/BatchSettlement.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(dict(
                ast=dict(absolutePath=source),
                metadata=dict(settings=dict(viaIR=True, optimizer=dict(runs=runs))),
            )))

        with TemporaryDirectory() as tmp, patch("compiled_runtime.CONTRACTS", Path(tmp)):
            source = "src/contracts/seal/settlement/BatchSettlement.sol"
            build("", source, 833)
            build("settlement", source, 2700)
            build("test", "test/mocks/BatchSettlement.sol", 3000)
            artifact = audit.candidate_artifact("BatchSettlement")
            self.assertEqual(artifact["metadata"]["settings"]["optimizer"]["runs"], 2700)
            build("other", "src/contracts/seal/other/BatchSettlement.sol", 3000)
            with self.assertRaisesRegex(ValueError, "Multiple sources"):
                audit.candidate_artifact("BatchSettlement")

    def test_public_record_inventory(self):
        self.check()
        self.assertEqual(len(self.inputs[0]["transactions"]), 51)
        self.assertEqual(len(self.inputs[0]["contracts"]), 28)
        self.assertEqual(len(self.inputs[1]["sealPool"]["positions"]), 12)

    def fresh_pool(self):
        journal, app, relay = self.inputs
        config = app["sealPool"]
        if prior := journal.pop("previousDepositAddresses", None):
            del config["previousDepositAddressFactory"], config["previousDepositAddressImplementation"]
            for doc in (app, config, relay):
                for role in ("factory", "implementation"):
                    del doc["codeHashes"][prior[role]["address"]]
        return journal, app, relay

    def test_a_fresh_pool_has_no_previous_factory(self):
        _, app, _ = self.fresh_pool()
        self.check()
        for field in ("previousDepositAddressFactory", "previousDepositAddressImplementation"):
            with patch.dict(app["sealPool"], {field: "0x" + "11" * 20}), self.assertRaises(ValueError):
                self.check()

    def test_previous_factory_requires_its_own_receipt_and_pins(self):
        # Exercise a replacement even when the public records describe a fresh pool.
        journal, app, relay = self.fresh_pool()
        config = app["sealPool"]
        current = next(tx for tx in journal["transactions"] if tx["step"] == "SealDepositAddressFactory")
        creation = dict(block=current["block"] - 1, hash="0x" + "aa" * 32)
        factory = dict(name="SealDepositAddressFactory", address="0x" + "11" * 20,
                       codeHash="0x" + "bb" * 32, **creation)
        implementation = dict(name="SealDepositAddress", address="0x" + "22" * 20,
                              codeHash="0x" + "cc" * 32, createdBy=factory["name"], **creation)
        prior = dict(factory=factory, implementation=implementation,
                     transaction=dict(step=factory["name"], address=factory["address"], **creation))
        journal["previousDepositAddresses"] = prior
        config["previousDepositAddressFactory"] = factory["address"]
        config["previousDepositAddressImplementation"] = implementation["address"]
        for doc in (app, config, relay):
            for item in (factory, implementation):
                doc["codeHashes"][item["address"]] = item["codeHash"]
        self.check()
        with patch.dict(config, previousDepositAddressFactory=config["depositAddressFactory"]), self.assertRaises(ValueError):
            self.check()
        with patch.dict(prior["transaction"], block=0), self.assertRaises(ValueError):
            self.check()
        with patch.dict(prior["implementation"], hash="other"), self.assertRaises(ValueError):
            self.check()
        for doc in (app, config, relay):
            for item in (factory, implementation):
                with patch.dict(doc["codeHashes"]), self.assertRaises(ValueError):
                    del doc["codeHashes"][item["address"]]
                    self.check()

    def test_default_run_checks_finality_and_explicit_rehearsals_select_their_records(self):
        default = audit.audit_options([])
        self.assertIsNone(default.block)
        self.assertIsNone(default.run)
        self.assertFalse(default.rehearsal)
        self.assertEqual(audit.audit_options(["0xf"]).block, "0xf")
        opts = audit.audit_options(["--run", "deployment"])
        self.assertEqual(opts.run, Path("deployment"))
        self.assertFalse(opts.rehearsal)
        opts = audit.audit_options(["--rehearsal", "--run", "local"])
        self.assertEqual(opts.run, Path("local"))
        self.assertTrue(opts.rehearsal)
        with patch("sys.stderr"):
            for args in (["--rehearsal"], ["--run", "run", "latest"],
                         ["--rehearsal", "--run", "local", "0x123"]):
                with self.subTest(args=args), self.assertRaises(SystemExit):
                    audit.audit_options(args)

    def test_default_audit_checks_records_before_requesting_chain_data(self):
        with patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                patch.object(audit, "check_records", side_effect=ValueError("bad records")) as records, \
                patch.object(audit, "rpc") as rpc:
            with self.assertRaisesRegex(ValueError, "bad records"):
                audit.snapshot("finalized")
            records.assert_called_once_with(*self.inputs, self.profile, self.pins)
            rpc.assert_not_called()

    def test_separate_rpc_targets(self):
        local = "http://127.0.0.1:8545"
        remote = "https://example.invalid"
        audit.check_endpoint(remote, False)
        audit.check_endpoint(local, True)
        for url in (remote, local + "/path", local + "?q=1", "http://127.0.0.1"):
            with self.assertRaises(ValueError):
                audit.check_endpoint(url, True)
        with self.assertRaises(ValueError):
            audit.check_endpoint(local, False)

    def test_fork_records_only_the_origin_number_and_hash(self):
        info = dict(forkConfig=dict(forkUrl="https://example.invalid", forkBlockNumber=10))
        header = dict(number="0xa", hash="0x" + "12" * 32)
        with patch.object(audit, "rpc", side_effect=[[info], [header]]):
            self.assertEqual(audit.fork_origin(), dict(number=10, hash=header["hash"]))
        with patch.object(audit, "rpc", return_value=[None]), self.assertRaises(ValueError):
            audit.fork_origin()

    def test_profile_and_journal_must_be_complete(self):
        journal, app, relay = self.inputs
        for doc, field in ((journal, "transactions"), (journal, "contracts"),
                           (app["sealPool"], "positions")):
            items = doc[field]
            for changed in (items[:-1], items + [items[0]]):
                with patch.dict(doc, {field: changed}), self.assertRaises(ValueError):
                    self.check()
        for doc in (app, relay):
            with patch.dict(doc, codeHashes={}), self.assertRaises(ValueError):
                self.check()

    def test_matching_hash_sets_still_require_the_correct_roles(self):
        config = self.inputs[1]["sealPool"]
        with patch.dict(config, aggregateVerifier=config["rootVerifier"]), self.assertRaises(ValueError):
            self.check()

    def test_pool_creation_and_checkpoint_must_agree(self):
        journal, app, relay = self.inputs
        for doc in (journal, app, app["sealPool"], relay):
            with patch.dict(doc, pool="0x" + "00" * 20), self.assertRaises(ValueError):
                self.check()
        with patch.dict(app["rpcPolicy"]["checkpoint"], number=0), self.assertRaises(ValueError):
            self.check()
        nested = next(c for c in journal["contracts"] if c["name"] == "SealDepositAddress")
        with patch.dict(nested, hash=journal["transactions"][0]["hash"]), self.assertRaises(ValueError):
            self.check()


class SepoliaResponses(unittest.TestCase):
    def reply(self, data):
        calls = [("eth_getBlockByNumber", ["finalized", False]), ("eth_chainId", [])]
        with patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                patch.object(audit.subprocess, "run") as send:
            send.return_value.returncode = 0
            send.return_value.stdout = json.dumps(data)
            return audit.rpc(calls)

    def test_position_arguments_survive_the_javascript_release_report(self):
        journal = audit.read_json(audit.SEPOLIA / "deployment-receipts.json")
        pool = audit.read_json(audit.SEPOLIA / "testnet-config.json")["sealPool"]
        profile = audit.read_json(audit.CONTRACTS / "deployments/profiles/position-sepolia.json")
        with patch.object(audit, "cast", return_value="0x00"):
            immutable = audit.staging_immutables(journal, pool, profile)
        calls = audit.configuration_calls(journal, pool, profile, immutable)
        positions = [args[0] for _, _, sig, args, _ in calls if sig == "registered(uint256)"]
        self.assertTrue(positions)
        self.assertEqual(positions, [str(int(p["id"], 16)) for p in pool["positions"]])

    def test_snapshot_requires_the_requested_height_and_a_complete_hash(self):
        block = {"number": "0xa", "hash": "0x" + "AB" * 32}
        for tag in ("finalized", "0xa"):
            self.assertEqual(audit.snapshot_id(block, tag), (10, block["hash"].lower()))
        for invalid in (None, {}, dict(block, number="0xb"), dict(block, hash="0x01")):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                audit.snapshot_id(invalid, "0xa")

    def test_throttled_requests_report_only_the_http_status(self):
        with patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                patch.object(audit.subprocess, "run") as send:
            send.return_value.returncode = 22
            send.return_value.stderr = "429"
            with self.assertRaisesRegex(RuntimeError, "^Sepolia RPC returned HTTP 429$"):
                audit.rpc([("eth_chainId", [])])
            send.return_value.stderr = "https://rpc.invalid/path"
            with self.assertRaisesRegex(RuntimeError, r"^Sepolia RPC transport failed \(curl exit 22\)$"):
                audit.rpc([("eth_chainId", [])])

    def test_runtime_reads_fit_three_call_providers_and_keep_registry_order(self):
        addresses = [f"0x{i:040x}" for i in range(8)]
        calls = [("eth_getCode", [address, "0x10"]) for address in addresses]
        groups = []

        def serve(*args, **kwargs):
            batch = json.loads(kwargs["input"])
            self.assertLessEqual(len(batch), 3)
            self.assertEqual([item["id"] for item in batch], list(range(len(batch))))
            groups.append([(item["method"], item["params"]) for item in batch])
            replies = [{"jsonrpc": "2.0", "id": item["id"], "result": item["params"][0]}
                       for item in reversed(batch)]
            return CompletedProcess([], 0, stdout=json.dumps(replies))

        with patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                patch.object(audit.subprocess, "run", side_effect=serve):
            self.assertEqual(audit.rpc(calls), addresses)
        self.assertEqual(groups, [calls[:3], calls[3:6], calls[6:]])

    @patch("time.sleep")
    def test_only_null_receipts_are_read_again_and_returned_to_their_original_entries(self, pause):
        calls = [("eth_getTransactionReceipt", [name]) for name in ("a", "b", "c", "d")]
        calls.append(("eth_getBlockByNumber", ["0xa", False]))
        # The node returns the batch out of order. A JSON-RPC error is not a null result.
        first = [{"jsonrpc": "2.0", "id": i, "result": result} for i, result in
                 [(2, {"transactionHash": "c"}), (0, None)]]
        first.append({"jsonrpc": "2.0", "id": 1, "error": {"code": -1}})
        tail = [{"jsonrpc": "2.0", "id": i, "result": None} for i in (1, 0)]
        second = [{"jsonrpc": "2.0", "id": 1, "result": {"transactionHash": "d"}},
                  {"jsonrpc": "2.0", "id": 0, "result": None}]
        with patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                patch.object(audit.subprocess, "run") as send:
            third = [{"jsonrpc": "2.0", "id": 0, "error": {"code": -1}}]
            send.side_effect = rpc_replies(first, tail, second, third)
            results = audit.rpc(calls)
        self.assertEqual(results, [None, None, {"transactionHash": "c"}, {"transactionHash": "d"}, None])
        self.assertEqual(send.call_count, 4)
        self.assertEqual(pause.call_count, 2)
        final = json.loads(send.call_args_list[3].kwargs["input"])
        self.assertEqual(final, [dict(jsonrpc="2.0", id=0, method=calls[0][0], params=calls[0][1])])
        followup = json.loads(send.call_args_list[2].kwargs["input"])
        self.assertEqual([(item["id"], item["method"], item["params"]) for item in followup],
                         [(0, *calls[0]), (1, *calls[3])])

    @patch("time.sleep")
    def test_null_receipts_can_recover_on_the_last_attempt(self, pause):
        calls = [("eth_getTransactionReceipt", [name]) for name in ("a", "b")]
        first = [{"result": None}, {"result": None}]
        partial = [{"result": {"transactionHash": "a"}}, {"result": None}]
        final = [{"result": {"transactionHash": "b"}}]
        with patch.object(audit, "_rpc_batch", side_effect=[first, partial] +
                          [[{"result": None}]] * 5 + [final]) as send:
            self.assertEqual(audit.rpc(calls), [{"transactionHash": "a"}, {"transactionHash": "b"}])
        self.assertEqual(send.call_args_list, [call(calls)] * 2 + [call(calls[1:])] * 6)
        self.assertEqual(pause.call_args_list, [call(0.25), call(0.5), call(0.75)] + [call(1)] * 4)

    @patch("time.sleep")
    def test_repeated_null_batch_retries_in_smaller_groups(self, pause):
        calls = [("eth_getTransactionReceipt", [i]) for i in range(6)]

        def serve(group):
            return [{"result": None if len(group) > 2 else {"index": params[0]}}
                    for _, params in group]

        with patch.object(audit, "_rpc_batch", side_effect=serve) as send:
            self.assertEqual(audit.rpc(calls), [{"index": i} for i in range(6)])
        self.assertEqual(send.call_args_list, [
            call(calls), call(calls), call(calls[:3]), call(calls[3:]),
            call(calls[:2]), call(calls[2:4]), call(calls[4:]),
        ])
        self.assertEqual(pause.call_count, 3)

    @patch("time.sleep")
    def test_a_receipt_retry_still_requires_consistent_response_ids(self, pause):
        missing = [{"jsonrpc": "2.0", "id": 0, "result": None}]
        unexpected = [{"jsonrpc": "2.0", "id": 1, "result": {}}]
        with patch.dict(os.environ, ETHEREUM_SEPOLIA_RPC="https://rpc.invalid"), \
                patch.object(audit.subprocess, "run") as send:
            send.side_effect = rpc_replies(missing, unexpected)
            with self.assertRaisesRegex(ValueError, "unexpected JSON-RPC response IDs"):
                audit.rpc([("eth_getTransactionReceipt", ["a"])])
            pause.assert_called_once()

    def test_batches_preserve_order_and_the_final_partial_group(self):
        calls = [("eth_call", [i]) for i in range(5)]
        with patch.object(audit, "rpc", side_effect=[[0, 1], [2, 3], [4]]) as rpc:
            self.assertEqual(list(audit.batched(calls, 2)), list(range(5)))
        self.assertEqual(rpc.call_args_list, [call(calls[:2]), call(calls[2:4]), call(calls[4:])])

    def test_restore_request_order_and_reject_inconsistent_replies(self):
        block = {"jsonrpc": "2.0", "id": 0, "result": {"number": "0x10"}}
        chain = {"jsonrpc": "2.0", "id": 1, "result": "0xaa36a7"}
        self.assertEqual(self.reply([chain, block]), [block["result"], chain["result"]])
        error = {"jsonrpc": "2.0", "id": 0, "error": {"code": -1}}
        self.assertEqual(self.reply([error, chain]), [None, chain["result"]])
        for replies in (chain, [block, block], [chain], [dict(block, id=False), chain],
                        [dict(block, error={"code": -1}), chain],
                        [dict(block, jsonrpc="1.0"), chain]):
            with self.subTest(replies=replies), self.assertRaises(ValueError):
                self.reply(replies)


if __name__ == "__main__":
    unittest.main()
