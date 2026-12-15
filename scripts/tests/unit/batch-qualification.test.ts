import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { settlementWaitMs } from "../support/batch-timeouts.ts";
import { batchLimits } from "../../lib/batch-cgroup.ts";
import {
  batchBinaries,
  batchHost,
  batchRehearsal,
  batchTiming,
  checkSettlementBinaries,
  gasBinaries,
  takeAppBinaries,
} from "../../lib/batch-qualification.ts";

test("only a new gas measurement selects release binaries outside a deployment rehearsal", () => {
  const measure = { "write-gas": true, binaries: "build dir" };
  assert.deepEqual(
    gasBinaries({ ...measure, threads: "1" }),
    batchRehearsal("build dir", "1"),
  );
  assert.equal(gasBinaries({}), undefined);
  assert.equal(gasBinaries({ "write-gas": true }), undefined);
  assert.equal(
    gasBinaries({ rehearsal: "run", binaries: "build dir" }),
    undefined,
  );
  assert.throws(
    () => gasBinaries({ ...measure, rehearsal: "run" }),
    /cannot overwrite/,
  );
  assert.throws(() => gasBinaries({ binaries: "build dir" }), /Use --binaries/);
  assert.throws(
    () => gasBinaries({ ...measure, binaries: "" }),
    /release directory/,
  );
  assert.throws(
    () => gasBinaries({ ...measure, threads: "0" }),
    /Expected 1 to 64/,
  );
  assert.throws(
    () => gasBinaries({ "write-gas": true, threads: "1" }),
    /Use --threads/,
  );
  assert.throws(
    () =>
      gasBinaries({ rehearsal: "run", binaries: "build dir", threads: "1" }),
    /Use --threads/,
  );
});

test("settlement checks outlast the full default or configured proof attempt", () => {
  assert.equal(settlementWaitMs(), 35 * 60_000);
  assert.equal(settlementWaitMs(60), 35 * 60_000);
  assert.equal(settlementWaitMs(1_800), 35 * 60_000);
  assert.equal(settlementWaitMs(3_600), 65 * 60_000);
});

function limits(files: Record<string, string>) {
  return batchLimits(async (path) => {
    if (Object.hasOwn(files, path)) return files[path];
    throw Object.assign(new Error("absent"), { code: "ENOENT" });
  });
}

test("qualification separates CPU bandwidth and both memory thresholds across ancestors", async () => {
  const root = "/sys/fs/cgroup";
  const team = root + "/group";
  const service = team + "/operator";
  assert.deepEqual(
    await limits({
      "/proc/self/cgroup": "0::/group/operator\n",
      [service + "/cgroup.procs"]: `0\n${process.pid}\n`,
      [service + "/memory.high"]: "2048\n",
      [service + "/memory.max"]: "max\n",
      [service + "/cpu.max"]: "154000 100000\n",
      [team + "/memory.high"]: "4096\n",
      [team + "/memory.max"]: "8192\n",
      [team + "/cpu.max"]: "90000 50000\n",
      [root + "/cpu.max"]: "max 100000\n",
    }),
    { memoryHighBytes: 2048, memoryMaxBytes: 8192, cpuQuotaCores: 1.54 },
  );
});

test("qualification distinguishes absent limits from unreadable cgroup data", async () => {
  const root = "/sys/fs/cgroup";
  const base = {
    "/proc/self/cgroup": "0::/\n",
    [root + "/cgroup.procs"]: String(process.pid),
  };
  assert.deepEqual(await limits(base), {
    memoryHighBytes: null,
    memoryMaxBytes: null,
    cpuQuotaCores: null,
  });
  assert.equal(await limits({ "/proc/self/cgroup": "1:cpu:/service" }), null);
  assert.equal(await limits({ "/proc/self/cgroup": "0::/../wrong" }), null);
  assert.equal(await limits({ ...base, [root + "/cgroup.procs"]: "0" }), null);
  assert.equal(await limits({ ...base, [root + "/cpu.max"]: "1 0" }), null);
  assert.equal(
    await limits({ ...base, [root + "/memory.max"]: "unknown" }),
    null,
  );
  assert.equal(
    await batchLimits(async () => {
      throw new Error("denied");
    }),
    null,
  );
});

test(
  "Linux qualification distinguishes process memory from host RAM",
  { skip: process.platform !== "linux" || process.arch !== "x64" },
  async () => {
    const host = await batchHost(
      batchRehearsal("bin", undefined, undefined, "off"),
    );
    assert.ok(host.totalRamBytes >= host.availableRamBytes);
    assert.ok(Number.isSafeInteger(host.processAvailableBytes));
    assert.ok(host.processAvailableBytes >= 0);
    const constraint = process.constrainedMemory();
    if (constraint > 0 && Number.isSafeInteger(constraint)) {
      assert.equal(host.processConstraintBytes, constraint);
    } else {
      assert.equal(host.processConstraintBytes, null);
    }
    assert.equal(host.scratch, null);
  },
);

test("the app uses one release directory and preserves browser arguments", () => {
  const args = [
    "--restore-db",
    "--binaries",
    "build dir",
    "--grep",
    "withdrawal",
  ];
  const files = takeAppBinaries(args);
  assert.ok(files);
  assert.equal(files.cli, resolve("build dir/seal"));
  assert.equal(files.service, resolve("build dir/seal-intent-service"));
  // Only host qualification provisions a scratch disk. Passing its directory to
  // the app makes the first real aggregation fail on a clean checkout.
  assert.deepEqual(files.batch, {
    sealStark: resolve("build dir/seal-stark"),
    rootKey: resolve(
      "seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key",
    ),
  });
  assert.deepEqual(batchBinaries("build dir").batch, files.batch);
  assert.deepEqual(args, ["--restore-db", "--grep", "withdrawal"]);
  assert.equal(takeAppBinaries(args), undefined);
  for (const rest of [[], ["--builder-fallback"], ["a", "--binaries", "b"]])
    assert.throws(() => takeAppBinaries(["--binaries", ...rest]), /DIR once/);
});

test("a settlement rehearsal uses the recorded service and prover from this checkout", () => {
  const files = {
    commit: "release",
    sha256: {
      "seal-intent-service": "s",
      "seal-stark": "p",
      "root16.key": "k",
      "seal_wasm_bg.wasm": "w",
    },
  };
  const fork = {
    commit: files.commit,
    binaries: ["seal-intent-service", "seal-stark"].map((name, index) => ({
      name,
      target: "linux",
      sha256: index ? "p" : "s",
      bytes: 1,
    })),
  };
  checkSettlementBinaries(fork, files);
  assert.throws(
    () => checkSettlementBinaries(fork, { ...files, commit: "old" }),
    /checkout/,
  );
  for (const file of fork.binaries) {
    assert.throws(
      () => checkSettlementBinaries({ ...fork, binaries: [file] }, files),
      /manifest/,
    );
    assert.throws(
      () =>
        checkSettlementBinaries(fork, {
          ...files,
          sha256: { ...files.sha256, [file.name]: "changed" },
        }),
      /manifest/,
    );
  }
});

const windows = [3600, 14400, 43200];
const transactions = Array.from({ length: 4 }, (_, i) => ({
  hash: `tx${i}`,
  block: 100 + i,
  signedBytes: 128 * 1024 + i,
}));
function log() {
  const rows: string[] = ["private startup output"];
  function record(event: string, details: unknown, time = 100) {
    rows.push(JSON.stringify({ event, time, details }));
  }
  record("batch route ready", {
    aggregateTimeoutSeconds: 1800,
    choiceSeconds: 1848,
    admissionSeconds: 2148,
    minimumWindowSeconds: 2268,
    threads: 4,
    windows,
  });
  record("batch started", { batch: "older" });
  record("batch settled", { transactionHash: "prior" });
  record("batch started", {
    batch: "retry",
    oldestQueueSeconds: 24,
    shortestDeadlineSeconds: 3600,
  });
  record("batch prover steps", {
    finished: false,
    steps: ["scratch: /private/run"],
  });
  record("batch started", {
    batch: "paid",
    oldestQueueSeconds: 61,
    shortestDeadlineSeconds: 3400,
  });
  record("batch prover steps", {
    finished: true,
    steps: [
      "scratch: /private/run",
      "[agg] Setup Level(1) node=0 seconds=5.210 VmHWM: 200 kB VmRSS: 180 kB",
      "[agg] Prove Root node=0 seconds=122.900 VmHWM: 400 kB VmRSS: 250 kB",
    ],
  });
  record("batch aggregated", { batch: "paid", seconds: 133 });
  for (const { hash, block } of transactions) {
    record("batch transaction sent", {
      transactionHash: "dropped",
      signedAt: 1,
    });
    record("batch transaction replaced", {
      transactionHash: hash,
      signedAt: 10,
    });
    record("batch receipt observed", { transactionHash: hash, block }, 23);
  }
  record("batch settled", { transactionHash: "tx3" });
  return rows.join("\n");
}
test("reports retries, peak memory so far, headroom and all four observed receipts", () => {
  const result = batchTiming(log(), transactions, windows);
  assert.deepEqual(
    result.trace.map((t) => t.finished),
    [false, true],
  );
  assert.equal(result.trace[1].steps[1].highWaterKiB, 400);
  assert.equal(result.trace[1].oldestQueueSeconds, 61);
  assert.equal(result.timeoutMarginSeconds, 1667);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.deepEqual(
    result.receipts.map((tx) => tx.over128KiB),
    [false, true, true, true],
  );
  assert.deepEqual(
    result.receipts.map((tx) => tx.signedToObservedSeconds),
    [13, 13, 13, 13],
  );
});
test("evidence fails on stale margins, incompatible waits, missing proof or unmatched receipts", () => {
  for (const changed of [
    log().replace("2148", "1248"),
    log().replace("3400", "1000"),
    log().replace("Prove Root", "Prove Wrap"),
    log().replace("batch receipt observed", "batch delayed"),
    log().replace('"block":100', '"block":101'),
    log().replace("VmHWM", "unknown"),
    log().replaceAll("tx3", "old"),
  ])
    assert.throws(() => batchTiming(changed, transactions, windows));
  assert.throws(() => batchTiming(log(), transactions, [14400]));
});
test("service defaults stay implicit, explicit timing settings have the relayer's bounds", () => {
  const defaults = batchRehearsal("dir").batch;
  assert.equal(defaults.scratch, resolve(".local/batch-rehearsal-scratch"));
  assert.equal(
    batchRehearsal("dir", undefined, undefined, "other").batch.scratch,
    resolve("other"),
  );
  assert.equal(defaults.threads, undefined);
  assert.equal(defaults.aggregateTimeoutSeconds, undefined);
  const explicit = batchRehearsal("dir", "4", "3600", "off").batch;
  assert.equal(explicit.threads, 4);
  assert.equal(explicit.scratch, "off");
  assert.equal(explicit.aggregateTimeoutSeconds, 3600);
  for (const v of ["-1", "0", "65", "0.5", "NaN"])
    assert.throws(() => batchRehearsal("dir", v));
  for (const v of ["0", "59", "3601", "60.5"])
    assert.throws(() => batchRehearsal("dir", "4", v));
});
