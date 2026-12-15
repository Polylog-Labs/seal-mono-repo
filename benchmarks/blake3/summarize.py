"""Report ratios of the pooled medians. Negative percentages are reductions."""

import statistics
import sys
from pathlib import Path


def summary(directory):
    timings = {}
    names = ("Poseidon1", "BLAKE3", "Keccak256")
    for trial in range(1, 4):
        for row in (directory / f"cpu-{trial}.txt").read_text().splitlines():
            if row.startswith("path_ns "):
                _, _, name, val = row.split()
                timings.setdefault(name, []).append(float(val) / 1000)
    medians = {}
    for name in names:
        values = timings[name]
        if len(values) != 45:
            raise ValueError("Expected 15 samples in each of three trials")
        medians[name] = statistics.median(values)
        q = statistics.quantiles(values)
        print(
            f"{name:10} n={len(values)} median={medians[name]:.3f} µs IQR={q[0]:.3f}–{q[2]:.3f} µs"
        )
    data = {}
    for row in (directory / "evm.txt").read_text().splitlines():
        fields = row.split()
        if fields[0] in names:
            data[fields[0]] = dict(zip(fields[1::2], fields[2::2], strict=True))

    def report(name, values):
        baseline = values[0]
        cells = [str(round(baseline, 3))] + [
            f"{v:,.3f} ({(v / baseline - 1) * 100:+.2f}%)" for v in values[1:]
        ]
        print(" | ".join([name, *cells]))

    report("path µs", [medians[name] for name in names])
    for key in ("node_gas", "path_gas", "code_bytes"):
        report(key, [int(data[name][key]) for name in names])


if __name__ == "__main__":
    summary(Path(sys.argv[1]) if len(sys.argv) > 1 else Path("results"))
