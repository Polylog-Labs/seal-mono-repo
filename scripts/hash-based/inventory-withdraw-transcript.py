"""Inventory a direct P100T proof and independently replay its Fiat–Shamir transcript."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = ROOT / "seal-pool/packages/contracts"
FIXTURES = ("transact-withdraw", "transact-transfer", "consolidate-three", "consolidate-eight")
TABLES = CONTRACTS / "src/contracts/seal/verifiers/generated"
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
               phase, "conditional: TraceAlpha.fresh_stage" if name == "trace" else "open: salted commitments")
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


def keccak(data):
    # Use the repository's pinned Foundry. hashlib.sha3_256 has different padding.
    value = subprocess.check_output(["cast", "keccak", "0x" + data.hex()], text=True)
    return bytes.fromhex(value.strip().removeprefix("0x"))


class Transcript:
    """The direct verifier's t_obs_*, t_flush and t_u32 on serialized bytes."""

    def __init__(self):
        self.buffer = b""
        self.remaining = 0
        self.flushes = []

    def observe(self, data):
        self.buffer += data
        self.remaining = 0

    def flush(self):
        digest = keccak(self.buffer)
        self.flushes.append(dict(input_bytes=len(self.buffer), digest="0x" + digest.hex()))
        self.buffer = digest
        self.remaining = 8

    def word(self):
        if not self.remaining:
            self.flush()
        self.remaining -= 1
        offset = self.remaining * FIELD_BYTES
        return int.from_bytes(self.buffer[offset:offset + FIELD_BYTES], "big")


def replay(fixture, constants, tables, data):
    """Recompute challenges from calldata. Fixture values are checked only after each draw."""
    transcript = Transcript()
    prime = constants["P"]

    def seed(name):
        start = constants["D_SEED_" + name]
        size = constants["D_SEED_" + name + "_LEN"]
        if start + size > len(tables):
            raise ValueError(f"truncated {name} seed")
        transcript.observe(tables[start:start + size])

    draws = {}

    def challenge(name):
        lanes = []
        while len(lanes) < 5:
            value = transcript.word() & 0x7fffffff
            if value < prime:
                lanes.append(value)
        if lanes != fixture[name]:
            raise ValueError(f"{name} differs from verifier fixture")
        draws[name] = dict(lanes=lanes, flush=len(transcript.flushes), remaining=transcript.remaining)

    def canonical(start, end):
        if end > len(data) or (end - start) % FIELD_BYTES:
            raise ValueError("truncated field region")
        for pos in range(start, end, FIELD_BYTES):
            if int.from_bytes(data[pos:pos + FIELD_BYTES], "little") >= prime:
                raise ValueError(f"noncanonical field at byte {pos}")

    start = constants["CD_OPENED"]
    fri = constants["CD_FRI_COMMITS"]
    final = constants["CD_FINAL_POLY"]
    nonce = constants["CD_POW"]
    queries = constants["CD_QUERIES"]
    canonical(start, fri)
    canonical(final, queries)
    seed("STARK")
    transcript.observe(data[:DIGEST_BYTES])
    for x in fixture["pv"]:
        if type(x) is not int or not 0 <= x < prime:
            raise ValueError("noncanonical public word")
        transcript.observe((x * constants["R_MONTY"] % prime).to_bytes(FIELD_BYTES, "little"))
    challenge("alpha")
    transcript.observe(data[DIGEST_BYTES:start])
    challenge("zeta")
    seed("PCS")
    transcript.observe(data[start:fri])
    challenge("alphaPcs")
    seed("FRI")
    for i in range(constants["NUM_ROUNDS"]):
        pos = fri + i * DIGEST_BYTES
        transcript.observe(data[pos:pos + DIGEST_BYTES])
        challenge(f"beta{i}")
    transcript.observe(data[final:nonce])
    # Observing the final polynomial empties the output buffer. The verifier
    # squeezes once before it appends the grinding nonce.
    transcript.flush()
    transcript.observe(data[nonce:queries])
    if transcript.word() & ((1 << constants["POW_BITS"]) - 1):
        raise ValueError("grinding check failed")
    indices = [transcript.word() & ((1 << constants["LOG_LDE"]) - 1)
               for _ in range(constants["NUM_QUERIES"])]
    if indices != fixture["indices"]:
        raise ValueError("drawn query indices differ from verifier fixture")
    return dict(flushes=transcript.flushes, challenges=draws, indices=indices)


def load_profile(name):
    key = name.split("-")[0].capitalize() + "P100T"
    constants = {k: int(v) for k, v in re.findall(
        r"uint256 internal constant (\w+) = (\d+);", (TABLES / (key + "Constants.sol")).read_text()
    )}
    encoded = re.findall(r'bytes memory d = hex"([a-f0-9]+)";', (TABLES / (key + "Data.sol")).read_text())
    if len(encoded) != 1 or not encoded[0].startswith("00"):
        raise ValueError("expected one STOP-prefixed verifier data table")
    return constants, bytes.fromhex(encoded[0][2:])


def report(name):
    path = CONTRACTS / f"test/fixtures/seal/{name}-p100t.json"
    raw = path.read_bytes()
    fixture = json.loads(raw)
    constants, tables = load_profile(name)
    calldata = bytes.fromhex(fixture["calldata"].removeprefix("0x"))
    if (fixture["profile"] != "P100T" or len(fixture["pv"]) != constants["NUM_PUBLIC"]
            or len(fixture["indices"]) != constants["NUM_QUERIES"]):
        raise ValueError("fixture and verifier profile disagree")
    transcript = replay(fixture, constants, tables, calldata)
    ranges = inventory(constants, transcript["indices"], len(calldata))
    return dict(fixture=str(path.relative_to(ROOT)), fixture_sha256=hashlib.sha256(raw).hexdigest(),
                proof_bytes=len(calldata), public_values=dict(words=len(fixture["pv"]), coverage="public"),
                transcript=transcript, ranges=ranges)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", choices=(*FIXTURES, "all"), default=FIXTURES[0])
    name = parser.parse_args().fixture
    print(json.dumps([report(f) for f in FIXTURES] if name == "all" else report(name), indent=2))


if __name__ == "__main__":
    main()
