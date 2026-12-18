"""The V1 review links the same role graph and revision before and after a run."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import compiled_runtime
from compiled_runtime import immutable_layout
from ethereum_review import LINKS, check_comparison, resolve_links, verifier_parameters


class Review(unittest.TestCase):
    def test_openzeppelin_build_link_requires_the_exact_source_and_hash(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            contracts = root / "seal-pool/packages/contracts"
            lib = contracts / "lib"
            lib.mkdir(parents=True)
            package = root / ".local/solidity-compat/openzeppelin-contracts"
            package.mkdir(parents=True)
            (lib / package.name).symlink_to(package, target_is_directory=True)
            source = package / "IERC20.sol"
            source.write_text("interface IERC20 {}")
            name = "lib/openzeppelin-contracts/IERC20.sol"
            artifact = {"metadata": {"sources": {name: {"keccak256": "expected"}}}}
            with (
                patch.multiple(compiled_runtime, ROOT=root, CONTRACTS=contracts),
                patch.object(compiled_runtime, "source_hash", return_value="expected") as digest,
            ):
                compiled_runtime.verify_artifact_sources(artifact)
                digest.assert_called_once_with(source)
                digest.return_value = "changed"
                with self.assertRaisesRegex(ValueError, "differs from candidate source"):
                    compiled_runtime.verify_artifact_sources(artifact)
                digest.reset_mock()
                other = package / "Other.sol"
                source.rename(other)
                source.symlink_to(other)
                with self.assertRaisesRegex(ValueError, "Unexpected compiler source"):
                    compiled_runtime.verify_artifact_sources(artifact)
                digest.assert_not_called()

    def test_enabled_routes(self):
        self.assertEqual(len(LINKS), 13)
        addresses = {name: {"address": f"{i:#042x}"} for i, name in enumerate(LINKS, 1)}
        pool = {"aavePool": "aave", "weth": "weth", "poolManager": "safe"}
        links = resolve_links(addresses, pool)
        self.assertEqual(links["SealPool"]["POOL_MANAGER"], "safe")
        self.assertEqual(links["SealPool"]["aavePool"], "aave")
        self.assertEqual(links["SealPool"]["weth"], "weth")
        self.assertEqual(links["SealPool"]["hasher"], addresses["Poseidon1KB16"]["address"])
        self.assertEqual(links["SealPool"]["rootVerifier"], addresses["BatchSettlement"]["address"])
        root = "RootVerifierTransact16P100"
        self.assertEqual(links["BatchSettlement"]["aggregateVerifier"], addresses[root]["address"])
        for i in range(3):
            self.assertEqual(links[root][f"DATA{i}"], addresses[f"RootTransact16P100Data{i}"]["address"])
        for getter, profile in (("verifier", "Transact"), ("consolidateVerifier", "Consolidate")):
            verifier = profile + "VerifierP100T"
            stage = profile + "ConstraintsP100T"
            self.assertEqual(links["SealPool"][getter], addresses[verifier]["address"])
            self.assertEqual(links[verifier]["OOD"], addresses[stage]["address"])
            table = addresses[profile + "P100TData"]["address"]
            self.assertEqual(links[verifier]["DATA"], table)
            self.assertEqual(links[stage]["DATA"], table)

    def test_generated_profiles(self):
        for name, queries, grinding in [
            ("TransactP100T", 17, 22),
            ("ConsolidateP100T", 17, 22),
            ("RootTransact16P100", 22, 24),
        ]:
            profile = verifier_parameters(name)
            self.assertEqual((profile["queries"], profile["queryPowBits"]), (queries, grinding))

    def test_same_layout_across_solc_id_offsets(self):
        nodes = [
            {"mutability": "immutable", "id": 17, "name": "DATA"},
            {"mutability": "immutable", "id": 20, "name": "OOD"},
        ]
        data = [{"start": 4, "length": 32}, {"start": 88, "length": 32}]
        ood = [{"start": 44, "length": 32}]
        artifact = {
            "ast": {"nodes": [{"nodeType": "ContractDefinition", "nodes": nodes}]},
            "deployedBytecode": {"immutableReferences": {"10": data, "13": ood}},
        }
        self.assertEqual(immutable_layout("direct", artifact), {"DATA": data, "OOD": ood})

    def test_one_revision_and_complete_runtime_set(self):
        contracts = [dict(name=name, runtimeBytes=32, compiler={}) for name in LINKS]
        build = {"contracts": contracts}
        report = dict(
            sourceCommit="reviewed", deploymentCommit="reviewed",
            runtimes=[dict(matched=True, **contract) for contract in contracts],
        )
        check_comparison("reviewed", build, report)
        with self.assertRaisesRegex(ValueError, "same candidate"):
            check_comparison("other", build, report)
        with self.assertRaisesRegex(ValueError, "same candidate"):
            check_comparison("reviewed", build, dict(report, deploymentCommit="other"))
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            check_comparison("reviewed", build, dict(report, runtimes=report["runtimes"][:-1]))
        report["runtimes"][0]["matched"] = False
        with self.assertRaisesRegex(ValueError, "Deployment differs for SealPool"):
            check_comparison("reviewed", build, report)


if __name__ == "__main__":
    unittest.main()
