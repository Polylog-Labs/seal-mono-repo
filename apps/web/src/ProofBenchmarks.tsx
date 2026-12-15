import { useEffect, useRef, useState } from "react";
import { ProofStatus, type ProofTiming } from "./components/ProofStatus";
import { ChevronDown, Timer } from "lucide-react";
import { usePhoneLayout } from "../../shared/use-phone-layout";
import { runBenchmarkProof } from "./benchmark-proofs";
import { FileExportButton } from "./components/FileExportButton";
import { appShell } from "./platform/shell";
import {
  BENCHMARK_ACTIONS,
  BENCHMARK_COUNTS,
  type BenchmarkAction,
  type BenchmarkNoteCount,
} from "./benchmark-proofs";
import { en, plural, say, t } from "../../shared/i18n/core";
import {
  singleThreadShort,
  singleThreadText,
} from "./components/proof-loading";
import type { SingleThreadReason } from "./stark-prover";
import { useProofWarmup } from "./use-proof-warmup";

type Case = {
  name: BenchmarkAction;
  inputCount: BenchmarkNoteCount;
  assetCount: number;
  pass: number;
};
type Result = Case & {
  circuit: string;
  circuitCapacity: number;
  threads?: number;
  /** Why the proof ran on one thread, when it did. */
  singleThreadReason?: SingleThreadReason;
  computeMilliseconds?: number;
  setupMilliseconds?: number;
  milliseconds: number;
  millisecondsPerNote: number;
  proof: Awaited<ReturnType<typeof runBenchmarkProof>>["proof"];
  depth: number;
  proofCount: 1;
  transactionCount: 1;
};
const keyOf = (row: Case) => `${row.name}-${row.inputCount}-${row.pass}`;

export function ProofBenchmarks({ disabled = false }: { disabled?: boolean }) {
  const phone = usePhoneLayout();
  const [proofTiming, setProofTiming] = useState<ProofTiming>();
  const [results, setResults] = useState<Result[]>([]);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [inputCount, setInputCount] = useState<BenchmarkNoteCount | "compare">(
    "compare",
  );
  const [action, setAction] = useState<BenchmarkAction | "All">("Combine");
  const [repeat, setRepeat] = useState(false);
  const [active, setActive] = useState<string>();
  const [startedAt, setStartedAt] = useState<number>();
  const [elapsed, setElapsed] = useState(0);
  const [runCases, setRunCases] = useState<Case[]>();
  const [measuredAt, setMeasuredAt] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const stop = useRef(false);
  const controller = useRef<AbortController | undefined>(undefined);
  // Ready the prover while the options are chosen.
  useProofWarmup(!disabled);
  useEffect(
    () => () => {
      stop.current = true;
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (startedAt === undefined) return;
    const tick = () => setElapsed(performance.now() - startedAt);
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [startedAt]);
  const cases: Case[] = [];
  for (let pass = 1; pass <= (repeat ? 2 : 1); pass++)
    for (const count of inputCount === "compare"
      ? BENCHMARK_COUNTS
      : [inputCount])
      for (const name of action === "All" ? BENCHMARK_ACTIONS : [action])
        if (count <= 2 || name === "Combine")
          cases.push({
            name,
            inputCount: count,
            assetCount: 1,
            pass,
          });

  async function benchmark() {
    if (controller.current) return;
    const activeRun = new AbortController();
    controller.current = activeRun;
    stop.current = false;
    setStopping(false);
    setRunning(true);
    setResults([]);
    setError("");
    setRunCases(cases);
    setMeasuredAt(new Date().toISOString());
    try {
      for (const [index, row] of cases.entries()) {
        if (stop.current) break;
        setActive(keyOf(row));
        setProofTiming(undefined);
        setStatus(
          en`${index + 1}/${cases.length} · ${row.name} · ${row.inputCount} notes: preparing inputs…`,
        );
        // Synthetic openings only. Never read the user's notes or call their wallet.
        const {
          proof,
          threads,
          singleThreadReason,
          computeMilliseconds,
          milliseconds,
        } = await runBenchmarkProof(
          row.name,
          row.inputCount,
          (message, timing) => {
            if (activeRun.signal.aborted) return;
            if (timing) {
              setStartedAt(performance.now() - timing.elapsedMs);
              setProofTiming({ ...timing, observedAt: performance.now() });
            }
            setStatus(
              `${index + 1}/${cases.length} · ${row.name} · ${row.inputCount} notes: ${message}`,
            );
          },
          activeRun.signal,
        );
        if (activeRun.signal.aborted) return;
        setResults((previous) => [
          ...previous,
          {
            ...row,
            circuit: proof.method,
            circuitCapacity: row.name === "Combine" ? 8 : 2,
            threads,
            singleThreadReason,
            milliseconds,
            computeMilliseconds,
            setupMilliseconds:
              computeMilliseconds === undefined
                ? undefined
                : Math.max(0, milliseconds - computeMilliseconds),
            millisecondsPerNote: milliseconds / row.inputCount,
            depth: 32,
            proof,
            proofCount: 1,
            transactionCount: 1,
          },
        ]);
        setStartedAt(undefined);
      }
      setStatus(
        stop.current
          ? en("Stopped. Completed measurements are available below.")
          : en`All ${cases.length} proofs verified.`,
      );
    } catch (e) {
      if (activeRun.signal.aborted) return;
      setError(
        e instanceof Error
          ? e.message
          : en("Benchmark failed. Retry this measurement."),
      );
      setStatus("");
    } finally {
      if (controller.current === activeRun) controller.current = undefined;
      setStartedAt(undefined);
      setActive(undefined);
      setRunning(false);
      setStopping(false);
    }
  }
  function resetDisplay() {
    setProofTiming(undefined);
    setRunCases(undefined);
    setResults([]);
    setStatus("");
    setError("");
  }
  const displayCases = runCases || cases;
  const milliseconds = (value: number) =>
    t("{milliseconds} ms", {
      milliseconds: Math.round(value).toLocaleString(),
    });
  const rows = displayCases.map((row) => {
    const result = results.find((r) => keyOf(r) === keyOf(row));
    const current = active === keyOf(row);
    const time = (
      <span data-testid={`proof-time-${row.name}`}>
        {result
          ? milliseconds(result.milliseconds)
          : current && startedAt !== undefined
            ? t("{seconds} s…", { seconds: (elapsed / 1000).toFixed(1) })
            : "—"}
      </span>
    );
    const action =
      row.name === "Combine"
        ? t("Combine balances")
        : row.name === "Claim"
          ? t("Claim & combine")
          : say(row.name);
    const pass = row.pass === 1 ? t("First") : t("Warm");
    const workers = (
      <>
        {result?.threads ?? "—"}
        {result?.singleThreadReason && (
          <small
            className="benchmark-thread-reason"
            title={say(singleThreadText(result.singleThreadReason))}
          >
            {say(singleThreadShort(result.singleThreadReason))}
          </small>
        )}
      </>
    );
    const perNote = result ? milliseconds(result.millisecondsPerNote) : "—";
    const className = current ? "benchmark-active" : "";
    if (phone)
      return (
        <details key={keyOf(row)} className={className}>
          <summary>
            <span>
              {action}
              <small>
                {t("Notes")} · {row.inputCount} · {pass}
              </small>
            </span>
            {time}
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <dl>
            <dt>{t("Assets")}</dt>
            <dd>{row.assetCount}</dd>
            <dt>{t("Proofs / txs")}</dt>
            <dd>1 / 1</dd>
            <dt>{t("Workers")}</dt>
            <dd>{workers}</dd>
            <dt>{t("Time / note")}</dt>
            <dd>{perNote}</dd>
          </dl>
        </details>
      );
    return (
      <tr key={keyOf(row)} className={className}>
        <td>{action}</td>
        <td>{row.inputCount}</td>
        <td>{row.assetCount}</td>
        <td>1 / 1</td>
        <td>{pass}</td>
        <td>{workers}</td>
        <td>{time}</td>
        <td>{perNote}</td>
      </tr>
    );
  });
  const title = appShell
    ? t("On-device proof benchmark")
    : t("Browser proof benchmark");
  return (
    <section className="proof-benchmarks" aria-label={title}>
      <div className="panel-heading">
        <h2>{title}</h2>
        <Timer size={21} />
      </div>
      <p>
        {t(
          "Compare 1, 2, 4 and 8 notes consumed in one batch. Each row generates and verifies one real proof for one transaction. This benchmark runs locally, sends no transaction and costs no gas.",
        )}
      </p>
      <div className="benchmark-options">
        <label>
          {t("Action")}
          <select
            aria-label={t("Benchmark action")}
            value={action}
            disabled={running || disabled}
            onChange={(event) => {
              resetDisplay();
              setAction(event.target.value as BenchmarkAction | "All");
            }}
          >
            <option value="All">{t("All batch actions")}</option>
            {BENCHMARK_ACTIONS.map((name) => (
              <option key={name} value={name}>
                {name === "Combine"
                  ? t("Combine balances")
                  : name === "Claim"
                    ? t("Claim & combine")
                    : name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("Input notes")}
          <select
            aria-label={t("Benchmark input notes")}
            value={inputCount}
            disabled={running || disabled}
            onChange={(event) => {
              resetDisplay();
              setInputCount(
                event.target.value === "compare"
                  ? "compare"
                  : (Number(event.target.value) as BenchmarkNoteCount),
              );
            }}
          >
            <option value="compare">{t("Compare 1 / 2 / 4 / 8")}</option>
            {BENCHMARK_COUNTS.map((count) => (
              <option key={count} value={count}>
                {count}
              </option>
            ))}
          </select>
        </label>

        <label className="batch-check">
          <input
            type="checkbox"
            checked={repeat}
            disabled={running || disabled}
            onChange={(event) => {
              resetDisplay();
              setRepeat(event.target.checked);
            }}
          />
          {t("Repeat with warm artifacts")}
        </label>
      </div>
      <p className="fine-print">
        {plural(
          cases.length,
          "Transfers and withdrawals spend up to two notes. Consolidation combines up to eight notes of one asset.",
          "Transfers and withdrawals spend up to two notes. Consolidation combines up to eight notes of one asset.",
        )}
      </p>
      <ProofStatus
        proofs={proofTiming ? [proofTiming] : []}
        preparing={running && !proofTiming}
      />
      {phone ? (
        <div
          className="proof-trials"
          role="group"
          aria-label={t("Batch proof timings")}
        >
          {rows}
        </div>
      ) : (
        <div
          className="proof-table"
          tabIndex={0}
          aria-label={t("Batch proof timings")}
        >
          <table>
            <thead>
              <tr>
                <th>{t("Action")}</th>
                <th>{t("Notes")}</th>
                <th>{t("Assets")}</th>
                <th>{t("Proofs / txs")}</th>
                <th>{t("Pass")}</th>
                <th>{t("Workers")}</th>
                <th>{t("Verified time")}</th>
                <th>{t("Time / note")}</th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>
      )}
      <div className="backup-actions">
        <button
          className="button secondary"
          disabled={disabled || running || cases.length === 0}
          onClick={() => void benchmark()}
        >
          {running ? <span className="spinner" /> : <Timer size={16} />}{" "}
          {running ? t("Benchmarking…") : t("Run proof benchmark")}
        </button>
        {running && (
          <button
            className="text-button"
            disabled={stopping}
            onClick={() => {
              stop.current = true;
              setStopping(true);
            }}
          >
            {t("Stop after current proof")}
          </button>
        )}
        {results.length > 0 && !running && (
          <FileExportButton
            className="text-button"
            file={() => ({
              name: "seal-proof-benchmark.json",
              text: JSON.stringify(
                {
                  format: "seal-proof-benchmark",
                  fixture: "synthetic-depth-32",
                  measuredAt,
                  userAgent: navigator.userAgent,
                  hardwareConcurrency: navigator.hardwareConcurrency,
                  viewport: {
                    width: innerWidth,
                    height: innerHeight,
                    devicePixelRatio,
                  },
                  measurement: appShell
                    ? "On-device setup, proving and local verification with synthetic notes. No transaction is submitted."
                    : "Browser wall time includes setup and computation. Setup includes artifact loading, integrity checks and worker initialization. Computation includes witness generation, proving and local verification. Fixture preparation, wallet approval, network confirmation and gas are excluded. First pass uses existing browser cache; the optional second pass reuses artifacts. No transactions are submitted. Peak memory is not measured.",
                  planned: runCases,
                  results,
                },
                null,
                2,
              ),
            })}
          >
            {appShell
              ? t("Export proofs and timings")
              : t("Download proofs & timings")}
          </FileExportButton>
        )}
      </div>
      <p className="fine-print">
        {appShell
          ? t(
              "Times include setup, native proving and verification on this device. No wallet is needed.",
            )
          : t(
              "Available on every network, without connecting a wallet. Uses synthetic notes; no assets move and no gas is spent. Times include artifact loading, witness generation, proving and local verification. The first pass uses your existing browser cache; a second pass reuses artifacts. Mobile emulation is not a real phone measurement.",
            )}
      </p>
      {status && (
        <p role="status" className="benchmark-status">
          {say(status)}
          {stopping && " "}
          {stopping && t("Stopping after the current proof.")}
        </p>
      )}
      {error && (
        <div role="alert" className="form-error">
          {say(error)}
        </div>
      )}
    </section>
  );
}
