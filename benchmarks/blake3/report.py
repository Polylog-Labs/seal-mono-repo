"""Compare matched direct or batch-client proofs with the same proof type."""

import json
import re
import sys
from pathlib import Path


def results(impl, kind):
    if not __debug__:
        raise RuntimeError("Run Python with assertions enabled")
    if kind in ("client", "recursive-slot"):
        directory = Path(sys.argv[1]) / f"{kind}-{impl}"
    else:
        directory = Path(sys.argv[1]) / f"proof-{impl}-{kind}"
    log = (directory / "measure.log").read_text()
    timing = (directory / "measure.time").read_text()
    if not re.search(r"Exit status: 0$", timing, re.MULTILINE):
        raise ValueError(f"Unsuccessful measurement for {impl} {kind}")
    if kind == "recursive-slot":
        keys = ["build_ms", "witnesses", "ops", "execute_ms", "alu_ops"]
        return {key: int(re.search(rf"\b{key}=(\d+)", log)[1]) for key in keys}
    common = {
        "prover_cpu_s": float(re.search(r"User time \(seconds\): ([\d.]+)", timing)[1]),
        "peak_kib": int(
            re.search(r"Maximum resident set size \(kbytes\): (\d+)", timing)[1]
        ),
        "prover_wall_ms": int(re.search(r"prove_ms=(\d+)", log)[1]),
    }
    if kind == "client":
        return {
            **common,
            "client_bytes": int(re.search(r"client_bytes=(\d+)", log)[1]),
            "verify_mean_us": int(re.search(r"verify_mean_us=(\d+)", log)[1]),
        }
    result = json.loads((directory / "gas.json").read_text())
    assert result["implementation"] == impl and result["statement"] == kind
    assert "plonky3_verified_us=" in log and "encoded_verify_mean_us=" in log
    assert int(re.search(r"proof_bytes=(\d+)", log)[1]) == result["proof_bytes"]
    result.update(
        **common,
        verify_mean_us=int(re.search(r"encoded_verify_mean_us=(\d+)", log)[1]),
        verifier_creation=result["creation"] + result["data_creation"],
    )
    return result


def main():
    kind = sys.argv[2]
    before, after = [results(impl, kind) for impl in ("baseline", "b3")]
    print("| Measure | Poseidon1 | BLAKE3 | Change |")
    print("| --- | ---: | ---: | ---: |")
    if kind == "recursive-slot":
        for label, key in (
            ("Witnesses", "witnesses"),
            ("Circuit operations", "ops"),
            ("ALU operations", "alu_ops"),
            ("Build verifier circuit, ms", "build_ms"),
            ("Execute verifier circuit, ms", "execute_ms"),
        ):
            a, b = before[key], after[key]
            print(f"| {label} | {a:,} | {b:,} | {b / a - 1:+,.2%} |")
        return
    rows = (
        (("Serialized client proof bytes", "client_bytes"),)
        if kind == "client"
        else (
            ("Proof bytes", "proof_bytes"),
            ("Calldata bytes", "calldata_bytes"),
            ("Verifier transaction gas", "gas"),
            ("Calldata floor gas", "floor"),
            ("Verifier + tables deployment gas", "verifier_creation"),
        )
    )
    verifier = "Client" if kind == "client" else "Flat"
    for label, key in rows + (
        ("Proving wall time, ms", "prover_wall_ms"),
        (f"{verifier} verification mean, µs", "verify_mean_us"),
        ("Process user CPU seconds", "prover_cpu_s"),
        ("Peak RSS, KiB", "peak_kib"),
    ):
        a, b = before[key], after[key]
        print(f"| {label} | {a:,} | {b:,} | {b / a - 1:+,.2%} |")


if __name__ == "__main__":
    main()
