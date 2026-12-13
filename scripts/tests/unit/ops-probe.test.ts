import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  DEFAULTS,
  evaluateHealth,
  evaluateMetrics,
  manifestIndexSha256,
  parsePrometheus,
  probe,
  type ProbeOptions,
} from "../../ops/probe.ts";

const INDEX = "<!doctype html><html><head><title>SEAL</title></head></html>";
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};
const pool = "0x" + "ab".repeat(20);
const health = (changes: Record<string, unknown> = {}) => ({
  ok: true,
  version: "0.1.0",
  commit: "abc",
  pool,
  chainId: 1,
  signingPaused: false,
  head: { number: 100, ageSeconds: 6 },
  executor: {
    address: "0x4edcf54d9bcf0f74c24745ecd3c9e8508b725a56",
    balanceEth: "0.500000000000000000",
    fundingRequired: false,
  },
  ...changes,
});
const METRICS = `# HELP seal_rpc_requests_total RPC requests.
# TYPE seal_rpc_requests_total counter
seal_rpc_requests_total{method="eth_call"} 94
seal_rpc_errors_total{method="eth_getLogs",kind="rejected"} 3
seal_chain_head_age_seconds 6
seal_executor_nonce_lag 0
seal_executor_nonce_lag_blocks 0
seal_executor_runway_days{basis="budget"} 4.5
seal_executor_runway_days{basis="spend"} +Inf
`;
const options = (changes: Partial<ProbeOptions> = {}): ProbeOptions => ({
  apps: ["https://app.example"],
  relayer: "https://relayer.example",
  chainId: 1,
  maxHeadAge: DEFAULTS.maxHeadAge,
  minExecutorEth: DEFAULTS.minExecutorEth,
  minRunwayDays: DEFAULTS.minRunwayDays,
  maxNonceLagBlocks: DEFAULTS.maxNonceLagBlocks,
  timeoutMs: 1000,
  ...changes,
});

/** A fetch that answers from a table of URL to response, and fails for anything else. */
function site(routes: Record<string, () => Response>) {
  return (async (input: string | URL) => {
    const route = routes[String(input)];
    if (!route) throw new Error("connection refused");
    return route();
  }) as typeof fetch;
}
const healthy = (changes: Record<string, () => Response> = {}) =>
  site({
    "https://app.example": () => new Response(INDEX, { headers: HEADERS }),
    "https://relayer.example/relay/health": () => Response.json(health()),
    "https://relayer.example/relay/metrics": () => new Response(METRICS),
    ...changes,
  });
const failed = (checks: { name: string; ok: boolean }[]) =>
  checks.filter((check) => !check.ok).map((check) => check.name);

test("Prometheus text parses names, labels, values and infinities", () => {
  const samples = parsePrometheus(METRICS);
  assert.equal(samples.length, 7);
  assert.deepEqual(samples[1], {
    name: "seal_rpc_errors_total",
    labels: { method: "eth_getLogs", kind: "rejected" },
    value: 3,
  });
  assert.equal(samples.at(-1)!.value, Infinity);
  assert.deepEqual(parsePrometheus('a{b="x\\"y"} 1 1700000000')[0].labels, {
    b: 'x"y',
  });
});

test("a healthy app and relayer pass every check", async () => {
  const checks = await probe(options(), healthy());
  assert.deepEqual(failed(checks), []);
  assert.ok(checks.some((check) => check.name === "metrics executor runway"));
});

const archive = {
  format: "seal-backup-v2",
  bucket: 1_048_576,
  readable: true,
  writable: true,
};
const archiveOrigin = "https://backup.example";

test("archive monitoring checks only selected origins and never looks up a slot or a peer", async () => {
  const seen: string[] = [];
  const addresses = [archiveOrigin, "https://other.example"];
  const checks = await probe(
    options({ relayer: null, apps: [], backups: addresses }),
    async (input, init) => {
      seen.push(String(input));
      assert.equal(init?.redirect, "error");
      return Response.json({
        ...archive,
        peers: ["https://unselected.example"],
        writable: String(input).startsWith(archiveOrigin),
      });
    },
  );
  assert.deepEqual(
    seen,
    addresses.map((origin) => origin + "/archive/backup/info"),
  );
  assert.deepEqual(failed(checks), ["backup https://other.example writes"]);
  assert.equal(JSON.stringify(checks).includes("unselected"), false);
});

test("archive monitoring distinguishes read outages, low write headroom and invalid replies", async () => {
  const name = "backup " + archiveOrigin;
  const check = async (reply: () => Response) => {
    const checks = await probe(
      options({ backups: [archiveOrigin] }),
      healthy({ [archiveOrigin + "/archive/backup/info"]: reply }),
    );
    assert.equal(JSON.stringify(checks).includes("untrusted"), false);
    return failed(checks);
  };
  assert.deepEqual(await check(() => Response.json(archive)), []);
  assert.deepEqual(
    await check(() => Response.json({ ...archive, readable: false })),
    [name + " reads"],
  );
  assert.deepEqual(
    await check(() => Response.json({ ...archive, writable: "true" })),
    [name + " writes"],
  );
  for (const response of [
    () => new Response("untrusted", { status: 503 }),
    () => new Response("untrusted"),
    () => Response.json({ ...archive, format: "untrusted" }),
    () => Response.json({ ...archive, bucket: 42 }),
    () => {
      throw new Error("untrusted");
    },
  ])
    assert.deepEqual(await check(response), [name]);
});

test("a stale head, a paused or underfunded executor and the wrong chain each fail", () => {
  const limits = options();
  for (const [change, name] of [
    [{ head: { number: 1, ageSeconds: 600 } }, "relayer head"],
    [{ head: { number: null, ageSeconds: null } }, "relayer head"],
    [{ signingPaused: true }, "relayer signing"],
    [{ chainId: 11155111 }, "relayer chain"],
    [{ ok: false }, "relayer live"],
    [
      {
        executor: {
          address: "0x1",
          balanceEth: "0.01",
          fundingRequired: false,
        },
      },
      "relayer executor balance",
    ],
    [
      { executor: { address: "0x1", balanceEth: "1", fundingRequired: true } },
      "relayer executor balance",
    ],
  ] as const)
    assert.deepEqual(failed(evaluateHealth(health(change), limits)), [name]);
});

test("metrics: a stuck nonce, a short runway and foreign metrics fail; missing gauges do not", () => {
  const limits = options();
  const stuck = METRICS.replace("nonce_lag 0", "nonce_lag 2").replace(
    "nonce_lag_blocks 0",
    "nonce_lag_blocks 5",
  );
  assert.deepEqual(failed(evaluateMetrics(parsePrometheus(stuck), limits)), [
    "metrics nonce lag",
  ]);
  const short = METRICS.replace('basis="budget"} 4.5', 'basis="budget"} 0.4');
  assert.deepEqual(failed(evaluateMetrics(parsePrometheus(short), limits)), [
    "metrics executor runway",
  ]);
  assert.deepEqual(failed(evaluateMetrics(parsePrometheus("up 1\n"), limits)), [
    "relayer metrics",
  ]);
});

test("an unreachable relayer, a missing security header and a changed index.html fail", async () => {
  const down = await probe(
    options(),
    healthy({
      "https://relayer.example/relay/health": () =>
        new Response("", { status: 502 }),
      "https://relayer.example/relay/metrics": () => {
        throw new Error("timeout");
      },
    }),
  );
  assert.deepEqual(failed(down), ["relayer health", "relayer metrics"]);

  const { "x-frame-options": _, ...missing } = HEADERS;
  const bare = await probe(
    options({ relayer: null }),
    healthy({
      "https://app.example": () => new Response(INDEX, { headers: missing }),
    }),
  );
  assert.deepEqual(failed(bare), ["site https://app.example headers"]);

  const released = createHash("sha256").update(INDEX).digest("hex");
  const manifest = {
    manifest: { site: { files: { "index.html": released } } },
  };
  assert.equal(manifestIndexSha256(manifest), released);
  assert.throws(() => manifestIndexSha256({ site: {} }), /names no index.html/);
  const matches = await probe(
    options({ relayer: null, indexSha256: released }),
    healthy(),
  );
  assert.deepEqual(failed(matches), []);
  const swapped = await probe(
    options({ relayer: null, indexSha256: released }),
    healthy({
      "https://app.example": () =>
        new Response(INDEX.replace("SEAL", "S3AL"), { headers: HEADERS }),
    }),
  );
  assert.deepEqual(failed(swapped), ["site https://app.example release"]);
});

test("the probe CLI reports a relayer outage and mismatched release, then clears each on recovery", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "seal-probe-rehearsal-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const release = "a".repeat(40);
  let commit = release;
  let relayerDown = false;
  let writable = true;
  let servedHtml = INDEX;
  const server = createServer((request, response) => {
    switch (request.url) {
      case "/":
        response.writeHead(200, HEADERS).end(servedHtml);
        break;
      case "/relay/health":
        response
          .writeHead(relayerDown ? 503 : 200, {
            "content-type": "application/json",
          })
          .end(JSON.stringify(health({ commit })));
        break;
      case "/archive/backup/info":
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ...archive, writable }));
        break;
      case "/relay/metrics":
        response.writeHead(200).end(METRICS);
        break;
      default:
        response.writeHead(404).end();
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const manifest = join(scratch, "release.json");
  const writeRelease = (commit?: string) =>
    writeFile(
      manifest,
      JSON.stringify({
        manifest: {
          commit,
          deployments: [
            {
              deployments: [
                { chainId: 1, pool, contracts: [{ address: pool }] },
              ],
            },
          ],
          site: {
            files: {
              "index.html": createHash("sha256").update(INDEX).digest("hex"),
            },
          },
        },
      }),
    );
  await writeRelease(release);
  const command = fileURLToPath(new URL("../../ops/probe.ts", import.meta.url));
  const run = async (failures: string[]) => {
    let output;
    try {
      output = (
        await promisify(execFile)(process.execPath, [
          "--experimental-strip-types",
          command,
          "--app",
          url,
          "--relayer",
          url,
          "--backup",
          url + "/",
          "--chain-id",
          "1",
          "--manifest",
          manifest,
          "--json",
        ])
      ).stdout;
      assert.equal(failures.length, 0);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        !("stdout" in error) ||
        error.code !== 1
      )
        throw error;
      assert.ok(failures.length);
      output = String(error.stdout);
    }
    assert.deepEqual(failed(JSON.parse(output)), failures);
  };
  await run([]);
  commit = "b".repeat(40);
  await run(["relayer revision"]);
  commit = release;
  await run([]);
  writable = false;
  await run([`backup ${url} writes`]);
  writable = true;
  await run([]);
  relayerDown = true;
  await run(["relayer health"]);
  relayerDown = false;
  await run([]);
  servedHtml = INDEX.replace("SEAL", "unreleased build");
  await run([`site ${url} release`]);
  servedHtml = INDEX;
  await run([]);

  for (const value of [undefined, release.slice(0, 7), "z".repeat(40)]) {
    await writeRelease(value);
    await assert.rejects(run([]), {
      code: 2,
      stderr: /full Ethereum release commit/,
    });
  }
});

test("the backup flag rejects wallet paths and credentials without printing them", async () => {
  const command = fileURLToPath(new URL("../../ops/probe.ts", import.meta.url));
  for (const invalid of [
    "https://private@example.org",
    "https://example.org/private",
    "https://example.org/?key=private",
  ]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [
        "--experimental-strip-types",
        command,
        "--backup",
        invalid,
      ]),
      (error: { code: number; stderr: string }) => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /--backup requires/);
        assert.doesNotMatch(error.stderr, /private/);
        return true;
      },
    );
  }
});

test("a release monitor checks the full relayer revision without logging a supplied label", () => {
  const expected = "a".repeat(40);
  const configured = options({ commit: expected });
  assert.deepEqual(
    failed(evaluateHealth(health({ commit: expected }), configured)),
    [],
  );
  for (const commit of [
    null,
    undefined,
    "a".repeat(7),
    "a".repeat(39) + "b",
    "unexpected-label",
  ]) {
    const result = evaluateHealth(health({ commit }), configured);
    assert.deepEqual(failed(result), ["relayer revision"]);
    assert.doesNotMatch(JSON.stringify(result), /unexpected-label/);
  }
  assert.deepEqual(
    failed(evaluateHealth(health({ commit: null }), options())),
    [],
  );
});

test("a different pool on the correct chain fails the relayer check", () => {
  const expected = options({ pool });
  assert.deepEqual(
    failed(evaluateHealth(health({ pool: "0x" + "AB".repeat(20) }), expected)),
    [],
  );
  for (const wrong of [undefined, "0x" + "cd".repeat(20)])
    assert.deepEqual(
      failed(evaluateHealth(health({ pool: wrong }), expected)),
      ["relayer pool"],
    );
});

test("rapid service failures are reported while a slower wallet is loading", async () => {
  const slowSite = (async (url: string) => {
    if (url === "https://app.example") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response(INDEX, { headers: HEADERS });
    }
    throw new Error("service unavailable");
  }) as typeof fetch;
  assert.deepEqual(failed(await probe(options(), slowSite)), [
    "relayer health",
    "relayer metrics",
  ]);
});
