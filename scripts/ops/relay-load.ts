/**
 * Load test for one intent service. Replays a mix of the requests open wallets make, from many
 * virtual clients at once, and reports throughput, latency per route and the refusals (429, 503).
 *
 * Run it against a local `make run` (or `just dev-fork`) relayer only, never against a public host:
 *
 *   node --experimental-strip-types scripts/ops/relay-load.ts --url http://127.0.0.1:8787 \
 *     --clients 200 --seconds 60
 *
 *   --url URL           the relayer (required)
 *   --clients N         virtual clients, each sending one request at a time (default 50)
 *   --seconds S         how long to run (default 30)
 *   --think-ms MS       pause between one client's requests, ±20 % (default 2000, a status poll)
 *   --mix SPEC          route weights (default status=8,info=1,health=1,feed=1)
 *                       routes: status, info, health, metrics, logs, feed, quote
 *   --feed-wait S       seconds a feed read waits for the next envelope (default 25)
 *   --spoof-ips         send a distinct X-Real-IP per client. Only for a local relayer whose
 *                       `trustedProxies` lists this machine's address, so each virtual client
 *                       gets its own rate-limit budget as behind nginx; otherwise all share one.
 *   --timeout-ms MS     per request (default 60000)
 *   --json              print the report as JSON
 *   --remote            allow a relayer that isn't on this machine (a test host you run)
 *
 * `status` polls `/relay/status/{id}` for random ids (the service answers `unknown`), `feed`
 * long-polls `/archive/feed` at the head, and `quote` posts a quote without admission work, so it
 * measures the slot path and the 428 challenge, not pricing. Exits 0 after the report, 2 on a
 * usage error.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

type Route =
  | "status"
  | "info"
  | "health"
  | "metrics"
  | "logs"
  | "feed"
  | "quote";
const ROUTES: Route[] = [
  "status",
  "info",
  "health",
  "metrics",
  "logs",
  "feed",
  "quote",
];

type Stats = {
  latencies: number[];
  codes: Map<string, number>;
};

export function parseMix(spec: string): [Route, number][] {
  const mix: [Route, number][] = [];
  for (const part of spec.split(",")) {
    const [name, weight] = part.split("=");
    if (!ROUTES.includes(name as Route))
      throw new Error(`Unknown route in --mix: ${name}`);
    const value = Number(weight ?? "1");
    if (!Number.isFinite(value) || value < 0)
      throw new Error(`Invalid weight in --mix: ${part}`);
    if (value > 0) mix.push([name as Route, value]);
  }
  if (!mix.length) throw new Error("--mix selects no route");
  return mix;
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[index];
}

function pick(mix: [Route, number][]): Route {
  const total = mix.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = Math.random() * total;
  for (const [route, weight] of mix) {
    roll -= weight;
    if (roll < 0) return route;
  }
  return mix[mix.length - 1][0];
}

function request(
  base: string,
  route: Route,
  feedWait: number,
  feedAfter: number,
): { url: string; init: RequestInit } {
  switch (route) {
    case "status":
      return {
        url: `${base}/relay/status/${randomBytes(32).toString("hex")}`,
        init: {},
      };
    case "info":
      return { url: `${base}/relay/info`, init: {} };
    case "health":
      return { url: `${base}/relay/health`, init: {} };
    case "metrics":
      return { url: `${base}/relay/metrics`, init: {} };
    case "logs":
      return { url: `${base}/archive/logs?limit=1`, init: {} };
    case "feed":
      return {
        url: `${base}/archive/feed?after=${feedAfter}&limit=1&wait=${feedWait}`,
        init: {},
      };
    case "quote":
      return {
        url: `${base}/relay/quote`,
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            operation: "withdraw",
            feeAsset: "0x0000000000000000000000000000000000000000",
          }),
        },
      };
  }
}

/** Whether `url` names this machine. */
export function loopback(url: string) {
  try {
    const host = new URL(url).hostname;
    return (
      ["localhost", "127.0.0.1", "[::1]"].includes(host) ||
      host.startsWith("127.")
    );
  } catch {
    return false;
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      clients: { type: "string", default: "50" },
      seconds: { type: "string", default: "30" },
      "think-ms": { type: "string", default: "2000" },
      mix: { type: "string", default: "status=8,info=1,health=1,feed=1" },
      "feed-wait": { type: "string", default: "25" },
      "spoof-ips": { type: "boolean", default: false },
      "timeout-ms": { type: "string", default: "60000" },
      json: { type: "boolean", default: false },
      remote: { type: "boolean", default: false },
    },
  });
  let mix: [Route, number][];
  try {
    if (!values.url) throw new Error("--url is required");
    if (!values.remote && !loopback(values.url))
      throw new Error(
        "--url must be a relayer on this machine. A load run against a shared relayer degrades it for everyone; pass --remote only for a host you run for testing.",
      );
    mix = parseMix(values.mix!);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
  const base = values.url!.replace(/\/+$/, "");
  const clients = Number(values.clients);
  const seconds = Number(values.seconds);
  const think = Number(values["think-ms"]);
  const feedWait = Number(values["feed-wait"]);
  const timeoutMs = Number(values["timeout-ms"]);
  if (
    ![clients, seconds, think, feedWait, timeoutMs].every(
      (n) => Number.isFinite(n) && n >= 0,
    ) ||
    clients < 1
  ) {
    console.error("Numeric options must be non-negative; --clients at least 1");
    process.exit(2);
  }

  // The feed's head, so feed reads wait at the head as an open app does.
  let feedAfter = 0;
  try {
    const head = await fetch(`${base}/archive/feed?limit=1`);
    if (head.ok) {
      const page = (await head.json()) as { head?: number };
      if (typeof page.head === "number") feedAfter = page.head;
    }
  } catch {
    // No archive here: feed reads answer as they will.
  }

  const stats = new Map<Route, Stats>();
  const record = (route: Route, ms: number, code: string) => {
    let entry = stats.get(route);
    if (!entry) stats.set(route, (entry = { latencies: [], codes: new Map() }));
    entry.latencies.push(ms);
    entry.codes.set(code, (entry.codes.get(code) ?? 0) + 1);
  };
  const deadline = performance.now() + seconds * 1000;
  const started = performance.now();

  const client = async (index: number) => {
    const ip = `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`;
    // Spread the clients' first requests over one think time.
    await sleep(Math.random() * think);
    while (performance.now() < deadline) {
      const route = pick(mix);
      const { url, init } = request(base, route, feedWait, feedAfter);
      const headers = new Headers(init.headers);
      if (values["spoof-ips"]) headers.set("x-real-ip", ip);
      const at = performance.now();
      let code: string;
      try {
        const response = await fetch(url, {
          ...init,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        await response.arrayBuffer();
        code = String(response.status);
      } catch (error) {
        code = (error as Error).name === "TimeoutError" ? "timeout" : "error";
      }
      record(route, performance.now() - at, code);
      await sleep(think * (0.8 + Math.random() * 0.4));
    }
  };
  await Promise.all(Array.from({ length: clients }, (_, i) => client(i)));
  const elapsed = (performance.now() - started) / 1000;

  const routes = [...stats.entries()].map(([route, entry]) => {
    const sorted = entry.latencies.sort((a, b) => a - b);
    const codes = Object.fromEntries(entry.codes);
    const other = [...entry.codes.entries()]
      .filter(
        ([code]) => !/^2\d\d$/.test(code) && code !== "429" && code !== "503",
      )
      .reduce((sum, [, n]) => sum + n, 0);
    return {
      route,
      requests: sorted.length,
      perSecond: Number((sorted.length / elapsed).toFixed(1)),
      p50Ms: Math.round(percentile(sorted, 50)),
      p99Ms: Math.round(percentile(sorted, 99)),
      tooMany: entry.codes.get("429") ?? 0,
      unavailable: entry.codes.get("503") ?? 0,
      other,
      codes,
    };
  });
  const total = routes.reduce((sum, r) => sum + r.requests, 0);
  const report = {
    url: base,
    clients,
    seconds: Number(elapsed.toFixed(1)),
    requests: total,
    perSecond: Number((total / elapsed).toFixed(1)),
    tooMany: routes.reduce((sum, r) => sum + r.tooMany, 0),
    unavailable: routes.reduce((sum, r) => sum + r.unavailable, 0),
    routes,
  };
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(
    `${report.requests} requests in ${report.seconds} s from ${clients} clients: ${report.perSecond}/s, ${report.tooMany} × 429, ${report.unavailable} × 503`,
  );
  console.log(
    ["route", "count", "per s", "p50 ms", "p99 ms", "429", "503", "other"]
      .map((h) => h.padStart(8))
      .join(""),
  );
  for (const r of routes)
    console.log(
      [
        r.route,
        r.requests,
        r.perSecond,
        r.p50Ms,
        r.p99Ms,
        r.tooMany,
        r.unavailable,
        r.other,
      ]
        .map((v) => String(v).padStart(8))
        .join(""),
    );
  for (const r of routes)
    if (r.other)
      console.log(`${r.route} other answers: ${JSON.stringify(r.codes)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
