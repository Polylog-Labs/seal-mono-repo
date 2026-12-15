"""Reconstruct the recursion dependency selected by the locked native prover."""

import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REV = "3a69ba61f713c8400b14eb3d8f0e52caa13512c7"
UPSTREAM = "git+https://github.com/Plonky3/Plonky3-recursion?rev=3a69ba6#" + REV
VENDOR = ROOT / "vendor/p3-recursion-3a69ba6"
PATCH = VENDOR.with_suffix(".diff")
# The standalone manifest is intentionally outside the source patch.
MANIFEST_SHA256 = "c067cb6ce35be57fa9711ceced4441c25b063922824368cd242daae4179843b1"


def run(directory, *args):
    return subprocess.check_output(args, cwd=directory, text=True).strip()


def inventory(directory):
    files = {}
    for path in directory.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Unexpected symlink {path}")
        if path.is_file():
            files[path.relative_to(directory)] = hashlib.sha256(
                path.read_bytes()
            ).hexdigest()
    return files


class RecursionSource(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        graph = json.loads(
            run(
                ROOT / "crates",
                "cargo",
                "metadata",
                "--locked",
                "--offline",
                "--format-version",
                "1",
            )
        )
        cls.packages = {p["id"]: p for p in graph["packages"]}
        cls.nodes = {n["id"]: n for n in graph["resolve"]["nodes"]}

    def package(self, name):
        found = [p for p in self.packages.values() if p["name"] == name]
        self.assertEqual(len(found), 1, f"expected one resolution of {name}")
        return found[0]

    def test_locked_native_graph(self):
        recursion = self.package("p3-recursion")
        self.assertEqual(Path(recursion["manifest_path"]), VENDOR / "Cargo.toml")
        self.assertIsNone(recursion["source"])
        self.assertIn("parallel", self.nodes[recursion["id"]]["features"])
        for parent, child in [
            ("seal-stark-cli", "seal-agg"),
            ("seal-agg", "p3-recursion"),
            ("p3-recursion", "p3-circuit"),
            ("p3-recursion", "p3-circuit-prover"),
            ("p3-recursion", "p3-poseidon2-circuit-air"),
        ]:
            node = self.nodes[self.package(parent)["id"]]
            deps = [
                d["pkg"]
                for d in node["deps"]
                if any(k["kind"] is None for k in d["dep_kinds"])
            ]
            self.assertIn(self.package(child)["id"], deps, f"{parent} -> {child}")
        for sibling in [
            "p3-circuit",
            "p3-circuit-prover",
            "p3-poseidon2-circuit-air",
            "p3-poseidon1-circuit-air",
            "p3-poseidon-circuit-cols",
        ]:
            self.assertEqual(self.package(sibling)["source"], UPSTREAM, sibling)

    def test_replay_source_patch(self):
        cache = Path(self.package("p3-circuit")["manifest_path"]).parents[1]
        self.assertEqual(run(cache, "git", "rev-parse", "HEAD"), REV)
        # Use committed objects. Never patch Cargo's working copy.
        with tempfile.TemporaryDirectory() as tmp:
            run(tmp, "git", "clone", "-q", "--shared", "--no-checkout", cache, ".")
            run(
                tmp,
                "git",
                "checkout",
                REV,
                "--",
                "recursion/src",
                "LICENSE-APACHE",
                "LICENSE-MIT",
            )
            # The compiled_verifier insertion has zero context. Plain git apply
            # can put it at EOF and still exit successfully.
            run(
                tmp,
                "git",
                "apply",
                "--unidiff-zero",
                "-p2",
                "--directory=recursion",
                PATCH,
            )
            tree = Path(tmp)
            expected = inventory(tree / "recursion")
            for name in ["LICENSE-APACHE", "LICENSE-MIT"]:
                expected[Path(name)] = hashlib.sha256(
                    (tree / name).read_bytes()
                ).hexdigest()
            expected[Path("Cargo.toml")] = MANIFEST_SHA256
            actual = inventory(VENDOR)
            self.assertEqual(actual.keys(), expected.keys())
            for name, digest in expected.items():
                self.assertEqual(actual[name], digest, str(name))
            print(run(tmp, "git", "diff", "--stat", "--", "recursion/src"))
            for path in [PATCH, ROOT / "crates/Cargo.lock"]:
                print(
                    hashlib.sha256(path.read_bytes()).hexdigest(),
                    path.relative_to(ROOT),
                )


if __name__ == "__main__":
    unittest.main()
