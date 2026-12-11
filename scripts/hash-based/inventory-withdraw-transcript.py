"""Inventory every byte of the committed direct P100T withdrawal proof."""

import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = ROOT / "seal-pool/packages/contracts"
FIXTURE = CONTRACTS / "test/fixtures/seal/transact-withdraw-p100t.json"
CONSTANTS = CONTRACTS / "src/contracts/seal/verifiers/generated/TransactP100TConstants.sol"
FIELD_BYTES = 4
EXTENSION_BYTES = 20
DIGEST_BYTES = 32


def sibling_count(indices, height):
    """Count missing siblings in the verifier's level-order pruned walk."""
    frontier = set(indices)
    if not frontier or min(frontier) < 0 or max(frontier) >= 1 << height:
        raise ValueError(f"invalid opening positions for a height-{height} tree")
    count = 0
    for _ in range(height):
        count += sum((index ^ 1) not in frontier for index in frontier)
        frontier = {index >> 1 for index in frontier}
    return count


def inventory(constants, indices, size):
    ranges = []

    def append(name, length, reader, phase, coverage):
        start = ranges[-1]["end"] if ranges else 0
        ranges.append(dict(name=name, start=start, end=start + length,
                           length=length, reader=reader, phase=phase, coverage=coverage))

    def boundary(key):
        actual = ranges[-1]["end"]
        if actual != constants[key]:
            raise ValueError(f"{key}: verifier offset {constants[key]}, inventory offset {actual}")

    def opening(name, cells, element_bytes, reader, phase, extra_reader=None):
        append(name, cells * element_bytes, reader, phase, "conditional: algebraic")
        append(name + " extra codewords", 5 * element_bytes, extra_reader or reader, phase,
               "open: auxiliary columns")

    def salted_opening(name, cells, reader):
        opening(name, cells, FIELD_BYTES, reader, "after query draws")
        append(name + " salt", constants["SALT_BYTES"], reader,
               "after query draws", "open: salted commitments")

    for name, phase in (("trace", "before alpha"), ("quotient", "before zeta"),
                        ("randomizer", "before zeta")):
        append(name + " commitment", DIGEST_BYTES, "transcript, Merkle root",
               phase, "open: salted commitments")
    boundary("CD_OPENED")

    points = [("randomizer at zeta", constants["W_RANDOM"]),
              ("trace at zeta", constants["W_TRACE"]),
              ("trace at g*zeta", constants["W_TRACE"])]
    points.extend((f"quotient chunk {i} at zeta", constants["W_CHUNK"]) for i in range(constants["NUM_CHUNKS"]))
    for i, (name, width) in enumerate(points):
        reader = "transcript, canonical scan, DEEP"
        opening(name, width - 5, EXTENSION_BYTES, reader if i == 0 else reader + ", OOD",
                "before alphaPcs", extra_reader=reader)
    boundary("CD_FRI_COMMITS")

    arities = [constants[f"LOG_ARITY_{i}"] for i in range(constants["NUM_ROUNDS"])]
    for i in range(len(arities)):
        append(f"FRI round {i} commitment", DIGEST_BYTES, "transcript, Merkle root",
               f"before beta{i}", "open: salted commitments")
    boundary("CD_FINAL_POLY")
    append("final polynomial", EXTENSION_BYTES, "canonical scan, transcript, FRI terminal",
           "before grinding", "conditional: FRI polynomial")
    boundary("CD_POW")
    append("query grinding nonce", FIELD_BYTES, "canonical check, transcript",
           "before query draws", "open: adaptive transcript")
    boundary("CD_QUERIES")

    for query in range(constants["NUM_QUERIES"]):
        prefix = f"query {query}"
        salted_opening(prefix + " randomizer row", constants["W_RANDOM"] - 5, "query_open")
        salted_opening(prefix + " trace row", constants["TRACE_WIDTH"], "query_open")
        for i in range(constants["NUM_CHUNKS"]):
            salted_opening(f"{prefix} quotient chunk {i} row", constants["W_CHUNK"] - 5, "query_open")
        for i, log_arity in enumerate(arities):
            append(f"{prefix} FRI round {i} sibling values",
                   ((1 << log_arity) - 1) * EXTENSION_BYTES, "query_fri",
                   "after query draws", "conditional: FRI polynomial")
            append(f"{prefix} FRI round {i} salt", constants["SALT_BYTES"], "query_fri",
                   "after query draws", "open: salted commitments")
        end = constants["CD_QUERIES"] + (query + 1) * constants["CD_PER_QUERY"]
        if ranges[-1]["end"] != end:
            raise ValueError(f"query {query}: inventory stride differs from the verifier")
    boundary("CD_SIBLINGS")

    height = constants["LOG_LDE"]
    count = sibling_count(indices, height)
    append("interleaved input-tree sibling triples", 3 * count * DIGEST_BYTES,
           "merkle3 (randomizer, trace, quotient)", "after query draws", "open: salted commitments")
    shift = 0
    for i, log_arity in enumerate(arities):
        shift += log_arity
        count = sibling_count([index >> shift for index in indices], height - shift)
        append(f"FRI round {i} Merkle siblings", count * DIGEST_BYTES,
               "merkle", "after query draws", "open: salted commitments")

    end = 0
    for interval in ranges:
        if interval["start"] != end or interval["length"] <= 0:
            raise ValueError(f"non-partition interval: {interval}")
        end = interval["end"]
    if end != size:
        raise ValueError(f"inventory ends at byte {end}, fixture has {size} bytes")
    return ranges


def main():
    raw = FIXTURE.read_bytes()
    fixture = json.loads(raw)
    constants = {key: int(value) for key, value in re.findall(
        r"uint256 internal constant (\w+) = (\d+);", CONSTANTS.read_text()
    )}
    calldata = bytes.fromhex(fixture["calldata"].removeprefix("0x"))
    if (fixture["profile"] != "P100T" or len(fixture["pv"]) != constants["NUM_PUBLIC"]
            or len(fixture["indices"]) != constants["NUM_QUERIES"]):
        raise ValueError("fixture and verifier profile disagree")
    ranges = inventory(constants, fixture["indices"], len(calldata))
    print(json.dumps(dict(fixture=str(FIXTURE.relative_to(ROOT)),
                          fixture_sha256=hashlib.sha256(raw).hexdigest(),
                          proof_bytes=len(calldata),
                          public_values=dict(words=len(fixture["pv"]), coverage="public"),
                          ranges=ranges), indent=2))


if __name__ == "__main__":
    main()
