"""Compare matched direct proofs using receipt gas, user CPU and peak RSS."""

import json
import re
import sys
from pathlib import Path


def results(impl, kind):
    directory = Path(sys.argv[1]) / f"proof-{impl}-{kind}"
    result = json.loads((directory / "gas.json").read_text())
    assert result["implementation"] == impl and result["statement"] == kind
    log = (directory / "measure.log").read_text()
    timing = (directory / "measure.time").read_text()
    assert "plonky3_verified_us=" in log and "encoded_verify_mean_us=" in log
    assert int(re.search(r"proof_bytes=(\d+)", log)[1]) == result["proof_bytes"]
    result.update(
        prover_cpu_s=float(re.search(r"User time \(seconds\): ([\d.]+)", timing)[1]),
        peak_kib=int(
            re.search(r"Maximum resident set size \(kbytes\): (\d+)", timing)[1]
        ),
        prover_wall_ms=int(re.search(r"prove_ms=(\d+)", log)[1]),
        verify_mean_us=int(re.search(r"encoded_verify_mean_us=(\d+)", log)[1]),
        verifier_creation=result["creation"] + result["data_creation"],
    )
    return result


def main():
    kind = sys.argv[2]
    before, after = [results(impl, kind) for impl in ("baseline", "b3")]
    print("| Measure | Poseidon1 | BLAKE3 | Change |")
    print("| --- | ---: | ---: | ---: |")
    for label, key in (
        ("Proof bytes", "proof_bytes"),
        ("Calldata bytes", "calldata_bytes"),
        ("Verifier transaction gas", "gas"),
        ("Calldata floor gas", "floor"),
        ("Verifier + tables deployment gas", "verifier_creation"),
        ("Proving wall time, ms", "prover_wall_ms"),
        ("Flat verification mean, µs", "verify_mean_us"),
        ("Process user CPU seconds", "prover_cpu_s"),
        ("Peak RSS, KiB", "peak_kib"),
    ):
        a, b = before[key], after[key]
        print(f"| {label} | {a:,} | {b:,} | {b / a - 1:+,.2%} |")


if __name__ == "__main__":
    main()
