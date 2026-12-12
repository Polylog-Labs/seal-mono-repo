/**
 * External probe of SEAL's public surface, for cron jobs and uptime monitors. It reads only public
 * endpoints and signs nothing:
 *
 *   - each site (the app by default): answers 200 with HTML and the hosted security headers, and,
 *     with --manifest, serves every file named in the release manifest;
 *   - the relayer's /relay/health: live, on the expected chain, signing, a fresh head and a funded
 *     executor;
 *   - the relayer's /relay/metrics: the head age, signed transactions stuck unmined, and the
 *     executor's runway.
 *
 *   node --experimental-strip-types scripts/ops/probe.ts [options]
 *
 *   --app URL                 a site to check; repeat for several (default https://app.sealpool.app)
 *   --relayer URL             the relayer (default https://intent.sealpool.app); "none" skips it
 *   --chain-id N              the chain the relayer must serve
 *   --max-head-age S          oldest acceptable chain head, seconds (default 120)
 *   --min-executor-eth E      smallest acceptable executor balance (default 0.05)
 *   --min-runway-days D       smallest acceptable executor runway at the daily budget (default 1)
 *   --max-nonce-lag-blocks B  blocks a signed transaction may stay unmined (default 2)
 *   --manifest PATH           a release manifest (scripts/release/manifest.ts) the app must match
 *   --manifest-sha256 HEX    independent SHA-256 of the verified envelope file (required on L1)
 *   --timeout-ms MS           per request (default 10000)
 *   --json                    print the results as JSON
 *
 * SEAL_PROBE_APP (comma-separated) and SEAL_PROBE_RELAYER set the defaults. Exits 0 when every
 * check passes, 1 when one fails, 2 on a usage error. Alert rules: docs/operations/INCIDENTS.md.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

export type Check = { name: string; ok: boolean; detail: string };
export type ProbeOptions = {
  apps: string[];
  relayer: string | null;
  chainId?: number;
  pool?: string;
  maxHeadAge: number;
  minExecutorEth: number;
  minRunwayDays: number;
  maxNonceLagBlocks: number;
  /** index.html's SHA-256, from a release manifest. */
  indexSha256?: string;
  files?: Record<string, string>;
  timeoutMs: number;
};
type Fetch = typeof fetch;

export const DEFAULTS = {
  app: "https://app.sealpool.app",
  relayer: "https://intent.sealpool.app",
  maxHeadAge: 120,
  minExecutorEth: 0.05,
  minRunwayDays: 1,
  maxNonceLagBlocks: 2,
  timeoutMs: 10_000,
};

export type Sample = {
  name: string;
  labels: Record<string, string>;
  value: number;
};

/** Samples of the Prometheus text exposition format; comments and blank lines are skipped. */
export function parsePrometheus(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(
      /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+\d+)?$/,
    );
    if (!match) continue;
    const labels: Record<string, string> = {};
    for (const [, key, raw] of (match[2] ?? "").matchAll(
      /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g,
    ))
      labels[key] = raw.replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c));
    const value =
      match[3] === "+Inf"
        ? Infinity
        : match[3] === "-Inf"
          ? -Infinity
          : Number(match[3]);
    samples.push({ name: match[1], labels, value });
  }
  return samples;
}

const metric = (
  samples: Sample[],
  name: string,
  labels: Record<string, string> = {},
) =>
  samples.find(
    (sample) =>
      sample.name === name &&
      Object.entries(labels).every(
        ([key, value]) => sample.labels[key] === value,
      ),
  )?.value;

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function get(fetchImpl: Fetch, url: string, timeoutMs: number) {
  const started = performance.now();
  const response = await fetchImpl(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "seal-probe" },
  });
  const body = new Uint8Array(await response.arrayBuffer());
  return { response, body, ms: Math.round(performance.now() - started) };
}

/** The checks for one site: status, HTML, the hosted security headers, and the release's index.html. */
export async function checkSite(
  fetchImpl: Fetch,
  url: string,
  options: Pick<ProbeOptions, "indexSha256" | "files" | "timeoutMs">,
): Promise<Check[]> {
  const name = `site ${url}`;
  let page;
  try {
    page = await get(fetchImpl, url, options.timeoutMs);
  } catch (error) {
    return [
      { name, ok: false, detail: `unreachable: ${(error as Error).message}` },
    ];
  }
  const { response, body, ms } = page;
  const html = new TextDecoder().decode(body);
  const checks: Check[] = [
    {
      name,
      ok:
        response.status === 200 &&
        /^text\/html/i.test(response.headers.get("content-type") ?? ""),
      detail: `${response.status} ${response.headers.get("content-type") ?? "no content type"}, ${ms} ms`,
    },
  ];
  // A copy that lost these was not built or served as the hosted app is.
  const csp = response.headers.get("content-security-policy") ?? "";
  const headers =
    /frame-ancestors 'none'/.test(csp) &&
    response.headers.get("x-frame-options")?.toUpperCase() === "DENY" &&
    response.headers.get("x-content-type-options")?.toLowerCase() === "nosniff";
  checks.push({
    name: `${name} headers`,
    ok: headers,
    detail: headers
      ? "frame-ancestors, X-Frame-Options and nosniff present"
      : "a hosted security header is missing",
  });
  if (options.indexSha256) {
    const actual = sha256(body);
    checks.push({
      name: `${name} release`,
      ok: actual === options.indexSha256,
      detail:
        actual === options.indexSha256
          ? "index.html matches the release manifest"
          : `index.html ${actual} differs from the release manifest's ${options.indexSha256}`,
    });
  } else if (!/<html/i.test(html))
    checks[0] = {
      ...checks[0],
      ok: false,
      detail: `${checks[0].detail}; no HTML document`,
    };
  for (const [path, expected] of Object.entries(options.files ?? {})) {
    if (path === "index.html") continue;
    try {
      const asset = await get(
        fetchImpl,
        new URL(path, url.endsWith("/") ? url : url + "/").href,
        options.timeoutMs,
      );
      const ok = asset.response.ok && sha256(asset.body) === expected;
      checks.push({
        name: `${name} ${path}`,
        ok,
        detail: ok
          ? "matches release"
          : "HTTP response or SHA-256 differs from release",
      });
    } catch (error) {
      checks.push({
        name: `${name} ${path}`,
        ok: false,
        detail: (error as Error).message,
      });
    }
  }
  return checks;
}

/** The checks on /relay/health. */
export function evaluateHealth(
  health: any,
  options: Pick<
    ProbeOptions,
    "chainId" | "pool" | "maxHeadAge" | "minExecutorEth"
  >,
): Check[] {
  const checks: Check[] = [];
  checks.push({
    name: "relayer live",
    ok: health?.ok === true,
    detail:
      health?.ok === true
        ? `version ${health.version ?? "?"} ${health.commit ?? ""}`.trim()
        : "health reports ok: false",
  });
  if (options.chainId !== undefined)
    checks.push({
      name: "relayer chain",
      ok: health?.chainId === options.chainId,
      detail: `serves chain ${health?.chainId}, expected ${options.chainId}`,
    });
  if (options.pool)
    checks.push({
      name: "relayer pool",
      ok:
        typeof health?.pool === "string" &&
        health.pool.toLowerCase() === options.pool.toLowerCase(),
      detail: `serves pool ${health?.pool}, expected ${options.pool}`,
    });
  checks.push({
    name: "relayer signing",
    ok: health?.signingPaused === false,
    detail: health?.signingPaused === false ? "signing" : "signing is paused",
  });
  const age = health?.head?.ageSeconds;
  checks.push({
    name: "relayer head",
    ok: typeof age === "number" && age <= options.maxHeadAge,
    detail:
      typeof age === "number"
        ? `block ${health.head.number}, ${age} s old (limit ${options.maxHeadAge} s)`
        : "no chain head: the relayer cannot read its RPC",
  });
  const balance = Number(health?.executor?.balanceEth);
  checks.push({
    name: "relayer executor balance",
    ok:
      Number.isFinite(balance) &&
      balance >= options.minExecutorEth &&
      health?.executor?.fundingRequired !== true,
    detail: Number.isFinite(balance)
      ? `${health.executor.address} holds ${health.executor.balanceEth} ETH (minimum ${options.minExecutorEth})`
      : "executor balance unknown",
  });
  return checks;
}

/** The checks on /relay/metrics. A gauge the service does not export yet is not a failure. */
export function evaluateMetrics(
  samples: Sample[],
  options: Pick<
    ProbeOptions,
    "maxHeadAge" | "minRunwayDays" | "maxNonceLagBlocks"
  >,
): Check[] {
  const checks: Check[] = [];
  const requests = samples.some((s) => s.name === "seal_rpc_requests_total");
  checks.push({
    name: "relayer metrics",
    ok: requests,
    detail: requests
      ? `${samples.length} samples`
      : "no seal_rpc_requests_total: not the relayer's metrics",
  });
  const age = metric(samples, "seal_chain_head_age_seconds");
  if (age !== undefined)
    checks.push({
      name: "metrics head age",
      ok: age <= options.maxHeadAge,
      detail: `${age} s (limit ${options.maxHeadAge} s)`,
    });
  const lag = metric(samples, "seal_executor_nonce_lag") ?? 0;
  const lagBlocks = metric(samples, "seal_executor_nonce_lag_blocks");
  if (lagBlocks !== undefined)
    checks.push({
      name: "metrics nonce lag",
      ok: lag === 0 || lagBlocks <= options.maxNonceLagBlocks,
      detail: `${lag} signed unmined for ${lagBlocks} blocks (limit ${options.maxNonceLagBlocks})`,
    });
  const runway = metric(samples, "seal_executor_runway_days", {
    basis: "budget",
  });
  if (runway !== undefined)
    checks.push({
      name: "metrics executor runway",
      ok: runway >= options.minRunwayDays,
      detail: `${runway.toFixed(2)} days at the daily budget (minimum ${options.minRunwayDays})`,
    });
  return checks;
}

export async function probe(
  options: ProbeOptions,
  fetchImpl: Fetch = fetch,
): Promise<Check[]> {
  const sites = options.apps.map((url) => checkSite(fetchImpl, url, options));
  const relayer = options.relayer?.replace(/\/+$/, "");
  // Attach failure handlers before waiting for site files. A fast relayer outage
  // must produce a structured check even when downloading the site takes minutes.
  async function service(endpoint: "health" | "metrics"): Promise<Check[]> {
    if (!relayer) return [];
    try {
      const { response, body } = await get(
        fetchImpl,
        `${relayer}/relay/${endpoint}`,
        options.timeoutMs,
      );
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const text = new TextDecoder().decode(body);
      return endpoint === "health"
        ? evaluateHealth(JSON.parse(text), options)
        : evaluateMetrics(parsePrometheus(text), options);
    } catch (error) {
      return [
        {
          name: `relayer ${endpoint}`,
          ok: false,
          detail: `unreachable: ${(error as Error).message}`,
        },
      ];
    }
  }
  return (
    await Promise.all([...sites, service("health"), service("metrics")])
  ).flat();
}

/** index.html's SHA-256 in a release manifest, signed or not. */
export function manifestIndexSha256(document: any): string {
  const manifest = document?.manifest ?? document;
  const hash = manifest?.site?.files?.["index.html"];
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
    throw new Error("The release manifest names no index.html");
  return hash;
}

function releaseFiles(document: any): Record<string, string> {
  manifestIndexSha256(document);
  const files = (document.manifest ?? document).site.files;
  for (const [path, hash] of Object.entries(files)) {
    if (
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      /[\\:%?#]/.test(path) ||
      typeof hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(hash)
    ) {
      throw new Error("Invalid release file name or digest");
    }
  }
  return files;
}

// The operator verifies the signer threshold off-host, then provisions the hash
// of those exact bytes independently. The dependency-free probe holds no keys.
export function mainnetPool(document: any) {
  const release = document?.manifest;
  if (
    release?.format !== "seal-release-manifest" ||
    release.version !== 2 ||
    release.uncommittedSources !== false ||
    !Array.isArray(document.signatures) ||
    !document.signatures.length ||
    typeof document.digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(document.digest) ||
    !document.signatures.every((entry: any) =>
      [entry?.signer, entry?.scheme, entry?.signature].every(
        (value) => typeof value === "string" && value.trim() !== "",
      ),
    )
  )
    throw new Error(
      "Expected the signed v2 release envelope from a clean checkout",
    );
  const pools = new Set<string>();
  for (const file of release.deployments)
    for (const entry of file.deployments)
      if (entry.chainId === 1 && entry.contracts?.length) {
        if (
          !/^0x[0-9a-f]{40}$/i.test(entry.pool) ||
          /^0x0{40}$/i.test(entry.pool)
        )
          throw new Error("Invalid Ethereum pool in release");
        pools.add(entry.pool.toLowerCase());
      }
  if (pools.size !== 1)
    throw new Error("Expected one Ethereum pool in release");
  return [...pools][0];
}

function number(value: string | undefined, fallback: number, flag: string) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0)
    throw new Error(`${flag} needs a number`);
  return parsed;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let options: ProbeOptions;
  let json = false;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        app: { type: "string", multiple: true },
        relayer: { type: "string" },
        "chain-id": { type: "string" },
        "max-head-age": { type: "string" },
        "min-executor-eth": { type: "string" },
        "min-runway-days": { type: "string" },
        "max-nonce-lag-blocks": { type: "string" },
        manifest: { type: "string" },
        "manifest-sha256": { type: "string" },
        "timeout-ms": { type: "string" },
        json: { type: "boolean" },
      },
    });
    json = !!values.json;
    const apps =
      values.app ??
      (process.env.SEAL_PROBE_APP ?? DEFAULTS.app)
        .split(",")
        .map((url) => url.trim())
        .filter(Boolean);
    const relayer =
      values.relayer ?? process.env.SEAL_PROBE_RELAYER ?? DEFAULTS.relayer;
    for (const url of [...apps, ...(relayer === "none" ? [] : [relayer])])
      if (!/^https?:\/\//.test(url))
        throw new Error(`Not an http(s) URL: ${url}`);
    if (!apps.length) throw new Error("Supply at least one wallet URL");
    const chainId =
      values["chain-id"] === undefined
        ? undefined
        : number(values["chain-id"], 0, "--chain-id");
    const pin =
      values["manifest-sha256"] ?? process.env.SEAL_PROBE_MANIFEST_SHA256;
    if (chainId === 1 && (!values.manifest || !pin))
      throw new Error(
        "Ethereum requires --manifest and the approved --manifest-sha256",
      );
    const bytes = values.manifest
      ? await readFile(resolve(values.manifest))
      : undefined;
    if (pin !== undefined && (!bytes || sha256(bytes) !== pin))
      throw new Error("Release envelope differs from the approved SHA-256");
    const document = bytes && JSON.parse(bytes.toString("utf8"));
    const files = bytes ? releaseFiles(document) : undefined;
    options = {
      apps,
      relayer: relayer === "none" ? null : relayer,
      chainId,
      pool: chainId === 1 ? mainnetPool(document) : undefined,
      maxHeadAge: number(
        values["max-head-age"],
        DEFAULTS.maxHeadAge,
        "--max-head-age",
      ),
      minExecutorEth: number(
        values["min-executor-eth"],
        DEFAULTS.minExecutorEth,
        "--min-executor-eth",
      ),
      minRunwayDays: number(
        values["min-runway-days"],
        DEFAULTS.minRunwayDays,
        "--min-runway-days",
      ),
      maxNonceLagBlocks: number(
        values["max-nonce-lag-blocks"],
        DEFAULTS.maxNonceLagBlocks,
        "--max-nonce-lag-blocks",
      ),
      timeoutMs: number(
        values["timeout-ms"],
        DEFAULTS.timeoutMs,
        "--timeout-ms",
      ),
      files,
      indexSha256: files?.["index.html"],
    };
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const checks = await probe(options);
  if (json) console.log(JSON.stringify(checks, null, 2));
  else
    for (const check of checks)
      console.log(
        `${check.ok ? "ok  " : "FAIL"}  ${check.name}: ${check.detail}`,
      );
  return checks.every((check) => check.ok) ? 0 : 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.filename)
)
  process.exitCode = await main();
