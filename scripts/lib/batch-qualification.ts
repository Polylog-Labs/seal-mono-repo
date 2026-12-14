/** Private, loopback-only batch rehearsal. Return just the fields suitable for a release record. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, statfs } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import { verifyNative } from "../build/release-native.ts";
import { batchLimits } from "./batch-cgroup.ts";
import type { RehearsalFork } from "./rehearsal-fork.ts";

/** Select the service and prover without changing the prover's resource defaults. */
export function batchBinaries(directory?: string) {
  return {
    service: resolve(
      directory ?? "intent-service-rs/target/release",
      "seal-intent-service",
    ),
    batch: {
      sealStark: resolve(directory ?? "crates/target/release", "seal-stark"),
      rootKey: resolve(
        "seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key",
      ),
    },
  };
}

type BatchBinaries = ReturnType<typeof batchBinaries>;
export type BatchRehearsal = ReturnType<typeof batchRehearsal>;

/** Prepare a local batch run. Check the scratch directory with batchHost before starting it. */
export function batchRehearsal(
  directory?: string,
  threads?: string,
  timeout?: string,
  scratch?: string,
) {
  function setting(value: string | undefined, low: number, high: number) {
    if (value === undefined) return;
    const n = Number(value);
    assert.ok(
      Number.isSafeInteger(n) && n >= low && n <= high,
      `Expected ${low} to ${high}`,
    );
    return n;
  }
  const { service, batch } = batchBinaries(directory);
  return {
    service,
    batch: {
      ...batch,
      scratch:
        scratch === "off"
          ? "off"
          : resolve(scratch ?? ".local/batch-rehearsal-scratch"),
      threads: setting(threads, 1, 64),
      aggregateTimeoutSeconds: setting(timeout, 60, 3600),
    },
  };
}

/** A gas measurement deploys a fresh pool. A recorded deployment has its own inputs. */
export function gasBinaries(options: {
  "write-gas"?: boolean;
  rehearsal?: string;
  binaries?: string;
  threads?: string;
}) {
  const { binaries, threads, rehearsal, "write-gas": measure } = options;
  assert.ok(
    !measure || rehearsal === undefined,
    "The rehearsal cannot overwrite gas measurements",
  );
  if (measure && binaries !== undefined) {
    assert.ok(binaries.trim(), "Supply a release directory");
    return batchRehearsal(binaries, threads);
  }
  assert.equal(
    threads,
    undefined,
    "Use --threads with --write-gas and --binaries",
  );
  assert.ok(
    binaries === undefined || rehearsal !== undefined,
    "Use --binaries with --rehearsal or --write-gas",
  );
}

/** Recheck the executable bytes and checkout immediately before writing the measurements. */
export async function gasArtifacts(files: BatchRehearsal) {
  const artifacts = await batchArtifacts(files);
  verifyNative(dirname(files.service), artifacts.commit);
  return artifacts;
}

function rehearsalCommit() {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  assert.equal(git("status", "--porcelain"), "", "Qualify a clean checkout");
  return git("rev-parse", "HEAD");
}

async function hash(path: string) {
  const bytes = await readFile(path);
  assert.ok(bytes.length, "Empty rehearsal input");
  return createHash("sha256").update(bytes).digest("hex");
}

export type AppBinaries = BatchBinaries & { cli: string };

/** Remove our option before the wallet launcher forwards the remaining arguments to Playwright. */
export function takeAppBinaries(args: string[]): AppBinaries | undefined {
  const i = args.indexOf("--binaries");
  if (i < 0) return;
  const dir = args[i + 1];
  assert.ok(
    dir && !dir.startsWith("-") && args.lastIndexOf("--binaries") === i,
    "Supply --binaries DIR once",
  );
  args.splice(i, 2);
  return { ...batchBinaries(dir), cli: resolve(dir, "seal") };
}

export async function appArtifacts(files: AppBinaries) {
  const { commit, sha256 } = await batchArtifacts(files);
  return {
    commit,
    sha256: {
      ...sha256,
      seal: await hash(files.cli),
      "pkg-threads/seal_wasm_bg.wasm": await hash(
        "releases/prover/seal-wasm/pkg-threads/seal_wasm_bg.wasm",
      ),
    },
  };
}

export async function batchArtifacts({ service, batch }: BatchBinaries) {
  return {
    commit: rehearsalCommit(),
    sha256: {
      "seal-intent-service": await hash(service),
      "seal-stark": await hash(batch.sealStark),
      "root16.key": await hash(batch.rootKey),
      "seal_wasm_bg.wasm": await hash(
        "releases/prover/seal-wasm/pkg/seal_wasm_bg.wasm",
      ),
    },
  };
}

/** The isolated settlement suite must run the two executables in the fork record. */
export function checkSettlementBinaries(
  fork: Pick<RehearsalFork, "commit" | "binaries">,
  files: Awaited<ReturnType<typeof batchArtifacts>>,
) {
  assert.equal(files.commit, fork.commit, "Wrong settlement checkout");
  for (const name of ["seal-intent-service", "seal-stark"] as const) {
    assert.ok(
      fork.binaries.some(
        (item) => item.name === name && item.sha256 === files.sha256[name],
      ),
      `The local ${name} does not match the fork manifest`,
    );
  }
}

export async function batchHost({ batch }: BatchRehearsal) {
  assert.equal(
    process.platform,
    "linux",
    "Use the Linux release host for qualification",
  );
  const cpu = await readFile("/proc/cpuinfo", "utf8");
  const memory = await readFile("/proc/meminfo", "utf8");
  const constraint = process.constrainedMemory();
  const flags = /^flags\s*:\s*(.+)$/m.exec(cpu)?.[1].split(/\s+/);
  const available = Number(/^MemAvailable:\s+(\d+) kB/m.exec(memory)?.[1]);
  assert.ok(flags?.length && available > 0, "Missing Linux release host data");
  let scratch = null;
  if (batch.scratch !== "off") {
    await mkdir(batch.scratch, { recursive: true, mode: 0o700 });
    const fs = await statfs(batch.scratch);
    scratch = { filesystem: fs.type, availableBytes: fs.bavail * fs.bsize };
    assert.ok(
      scratch.availableBytes >= 6_000_000_000,
      "Need 6 GB free for prover scratch",
    );
  }
  return {
    cpu: cpus()[0].model,
    flags,
    availableParallelism: availableParallelism(),
    totalRamBytes: totalmem(),
    availableRamBytes: available * 1024,
    // A service or container can have less memory than /proc/meminfo reports.
    cgroupV2: await batchLimits(),
    processAvailableBytes: process.availableMemory(),
    processConstraintBytes:
      Number.isSafeInteger(constraint) && constraint > 0 ? constraint : null,
    scratch,
  };
}

type Row = { event: string; time: number; details: Record<string, any> };
type Tx = { hash: string; block: number; signedBytes: number };

function seconds(value: unknown) {
  assert.ok(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    "Missing batch timing",
  );
  return value;
}

function steps(lines: string[]) {
  // VmHWM is cumulative to the end of the step. Never publish scratch paths or unparsed stderr.
  return lines
    .filter((line) => line.startsWith("[agg]"))
    .map((line) => {
      const match =
        /^\[agg\] (Setup|Prove) (Level\(\d+\)|Digest|Wrap|Root) node=(\d+) seconds=(\d+\.\d+) /.exec(
          line,
        );
      assert.ok(match, "Unknown prover step");
      const rssKiB = Number(/VmRSS: (\d+) kB/.exec(line)?.[1]);
      const highWaterKiB = Number(/VmHWM: (\d+) kB/.exec(line)?.[1]);
      assert.ok(highWaterKiB >= rssKiB && rssKiB > 0, "Missing prover memory");
      return {
        phase: match[1],
        layer: match[2],
        node: Number(match[3]),
        seconds: Number(match[4]),
        rssKiB,
        highWaterKiB,
      };
    });
}

export function batchTiming(
  log: string,
  transactions: Tx[],
  windows: number[],
) {
  const rows: Row[] = [];
  for (const line of log.split("\n")) {
    if (!line.startsWith("{")) continue;
    const entry = JSON.parse(line);
    if (entry?.event?.startsWith("batch ") && entry.details) rows.push(entry);
  }
  const settings = rows
    .filter((r) => r.event === "batch route ready")
    .at(-1)?.details;
  assert.ok(settings, "Missing batch configuration");
  const timeout = seconds(settings.aggregateTimeoutSeconds);
  assert.equal(settings.choiceSeconds, timeout + 48);
  assert.equal(settings.admissionSeconds, timeout + 348);
  assert.equal(settings.minimumWindowSeconds, timeout + 468);
  assert.deepEqual(settings.windows, windows);
  assert.ok(
    windows.length && windows.every((w) => w >= timeout + 468),
    "Infeasible wallet window",
  );
  assert.equal(transactions.length, 4);
  const end = rows.findIndex(
    (r) =>
      r.event === "batch settled" &&
      r.details.transactionHash === transactions.at(-1)?.hash,
  );
  assert.ok(end >= 0, "Missing settlement event");
  const start =
    rows
      .slice(0, end)
      .map((r) => r.event)
      .lastIndexOf("batch settled") + 1;
  const events = rows.slice(start, end + 1);
  const attempts = events.filter((r) => r.event === "batch started");
  const chosen = attempts.at(-1)?.details;
  const proofs = events.filter((r) => r.event === "batch prover steps");
  assert.ok(
    chosen &&
      proofs.length === attempts.length &&
      proofs.at(-1)?.details.finished === true,
    "Missing aggregation attempt",
  );
  const aggregation = events
    .filter((r) => r.event === "batch aggregated")
    .at(-1);
  assert.ok(
    aggregation && aggregation.details.batch === chosen.batch,
    "Missing aggregation",
  );
  const aggregationSeconds = seconds(aggregation.details.seconds);
  const shortestDeadlineSeconds = seconds(chosen.shortestDeadlineSeconds);
  assert.ok(
    shortestDeadlineSeconds >= settings.choiceSeconds,
    "Batch started too late",
  );
  const trace = proofs.map(({ details }, index) => {
    const measured = steps(details.steps);
    if (details.finished)
      assert.ok(
        measured.some((s) => s.phase === "Prove" && s.layer === "Root"),
        "Missing root step",
      );
    return {
      finished: details.finished === true,
      oldestQueueSeconds: seconds(attempts[index].details.oldestQueueSeconds),
      steps: measured,
    };
  });
  const receipts = transactions.map((tx) => {
    const same = events.filter((e) => e.details.transactionHash === tx.hash);
    const signed = same.find((e) =>
      ["batch transaction sent", "batch transaction replaced"].includes(
        e.event,
      ),
    );
    const receipt = same.find((e) => e.event === "batch receipt observed");
    assert.ok(
      signed && receipt && receipt.details.block === tx.block,
      "Missing transaction timing",
    );
    return {
      hash: tx.hash,
      signedAt: seconds(signed.details.signedAt),
      receiptObservedAt: seconds(receipt.time),
      signedToObservedSeconds: seconds(receipt.time - signed.details.signedAt),
      over128KiB: tx.signedBytes > 128 * 1024,
    };
  });
  return {
    threads: seconds(settings.threads),
    windows,
    aggregateTimeoutSeconds: timeout,
    choiceSeconds: settings.choiceSeconds,
    admissionSeconds: settings.admissionSeconds,
    shortestDeadlineSeconds,
    aggregationSeconds,
    timeoutMarginSeconds: timeout - aggregationSeconds,
    trace,
    receipts,
  };
}
