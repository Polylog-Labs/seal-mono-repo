"""Check the two prover memory patches against the published crates and Cargo resolutions."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile
import unittest
from urllib.request import urlopen

from test_recursion_vendor import ROOT, VENDOR, inventory, run


VERSION = "0.9.0-rc.2"
# Published checksums from the crates.io index. The workspace lockfile lists
# path dependencies, so it has no registry checksum for either package.
ARCHIVES = {
    "p3-fri": "5375c6915178b6651823e9cd44dbea947a5c1029fd13d83c9904b54056d1a560",
    "p3-merkle-tree": "76c3255f4483fff346c8d6cd390b3ce585af080acdd14ed550462cd34c59e836",
}
REVISION = "fe5e46d755b8a7d9069778361e21b33e5978b377"
# License files in the upstream repository at REVISION, outside the archives.
LICENSES = {
    "LICENSE-APACHE": "3708458dee7f359ac6c9c5558023ed481be87e5372c43ebd7f2ca7ad23c12026",
    "LICENSE-MIT": "d6543a1b0a0a51d10b5f8c389324c7dfeba556b7f39815efd292927bde808700",
}


def package(name):
    return ROOT / "vendor" / f"{name}-{VERSION}"


def archive(name):
    filename = f"{package(name).name}.crate"
    if directory := os.environ.get("SEAL_P3_ARCHIVES"):
        return (Path(directory) / filename).read_bytes()
    cache = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/cache"
    for path in sorted(cache.glob(f"index.crates.io-*/{filename}")):
        return path.read_bytes()
    if os.environ.get("CARGO_NET_OFFLINE") == "true":
        raise FileNotFoundError(f"Supply {filename} in SEAL_P3_ARCHIVES for an offline comparison")
    with urlopen(f"https://static.crates.io/crates/{name}/{filename}", timeout=45) as response:
        return response.read()


def unpack(name, data, work):
    if hashlib.sha256(data).hexdigest() != ARCHIVES[name]:
        raise ValueError(f"{name} does not match the published archive checksum")
    prefix = package(name).name
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as crate:
        for member in crate:
            path = Path(member.name).relative_to(prefix)
            if not member.isfile() or ".." in path.parts:
                raise ValueError(f"Unexpected archive entry {member.name}")
            target = work / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as output:
                output.write(crate.extractfile(member).read())
    info = work / ".cargo_vcs_info.json"
    expected = dict(git=dict(sha1=REVISION), path_in_vcs=name.removeprefix("p3-"))
    if json.loads(info.read_bytes()) != expected:
        raise ValueError(f"{name} does not identify the expected source revision")
    info.unlink()
    (work / "Cargo.lock").unlink()


class ProverPackages(unittest.TestCase):
    def test_replay_memory_patches(self):
        for name in ARCHIVES:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                unpack(name, archive(name), work)
                folder = package(name)
                patch = folder.with_name(folder.name + ".diff")
                run(work, "git", "apply", "-p2", patch)
                expected = inventory(work) | {Path(k): v for k, v in LICENSES.items()}
                actual = inventory(folder)
                self.assertEqual(actual.keys(), expected.keys())
                for path, digest in expected.items():
                    self.assertEqual(actual[path], digest, str(path))
                print(name, len(actual), "files", "archive", ARCHIVES[name],
                      "patch", hashlib.sha256(patch.read_bytes()).hexdigest())

    def test_reject_wrong_bytes_before_unpacking(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "checksum"):
                unpack("p3-fri", b"wrong archive", Path(tmp))
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_selected_prover_features(self):
        stable = re.search(r"^RELAYER_RUST_VERSION\s*:=\s*(\S+)$", (ROOT / "Makefile").read_text(), re.M)
        self.assertIsNotNone(stable)
        native = ("-p", "seal-stark-cli", "--target", "x86_64-unknown-linux-gnu")
        wasm = ("-p", "seal-wasm", "--target", "wasm32-unknown-unknown")
        for mode, args in [
            ("native", native),
            ("browser", wasm),
            ("threads", (*wasm, "--features", "threads")),
        ]:
            with self.subTest(mode=mode):
                toolchain = (f"+{stable[1]}",) if mode == "native" else ()
                tree = run(ROOT / "crates", "cargo", *toolchain, "tree", "--offline", "--locked",
                           "--prefix", "none", "--edges", "normal", "--format", "{p}|{f}|", *args)
                expected = {
                    f"p3-fri v{VERSION} ({package('p3-fri')})": "lazy-lde",
                    f"p3-merkle-tree v{VERSION} ({package('p3-merkle-tree')})": "",
                    f"p3-recursion v0.1.0 ({VENDOR})": "parallel" if mode == "native" else "",
                    f"p3-maybe-rayon v{VERSION}": "" if mode == "browser" else "parallel",
                }
                features = "default,hash,prover,verifier"
                if mode != "native":
                    features = "compact-prover," + features
                expected[f"seal-core v0.1.0 ({ROOT / 'crates/seal-core'})"] = features
                names = {label.split()[0] for label in expected}
                selected = set()
                for line in tree.splitlines():
                    label, features, _ = line.rsplit("|", 2)
                    if label.split()[0] in names:
                        selected.add((label, features))
                self.assertEqual(selected, set(expected.items()))
                print(mode, "locked dependency versions, sources and features matched")


if __name__ == "__main__":
    unittest.main()
