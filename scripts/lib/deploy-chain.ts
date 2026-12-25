/**
 * Chain access for deployment tooling: endpoints, fork detection, the live
 * chain's execution rules, reads that tolerate lagging load-balanced nodes,
 * Safe and dependency checks, a local Anvil fork, and terminal prompts.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, openSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ReadStream, WriteStream } from "node:tty";
import {
  Contract,
  FetchRequest,
  JsonRpcProvider,
  ZeroAddress,
  getAddress,
  id,
  keccak256,
} from "ethers";

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

export function isLoopback(url: string) {
  return LOOPBACK.includes(new URL(url).hostname);
}

/** An endpoint for artifacts and logs: origin only, so API keys in paths or queries never land in a file. */
export function redactUrl(url: string) {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : "/…"}`;
}

export function connect(url: string, chainId?: number, timeoutMs = 120_000) {
  const parsed = new URL(url);
  assert.ok(
    ["http:", "https:"].includes(parsed.protocol),
    "Use an http(s) RPC URL",
  );
  assert.ok(
    !parsed.username && !parsed.password,
    "Keep credentials out of the RPC URL",
  );
  assert.ok(
    parsed.protocol === "https:" || isLoopback(url),
    "A remote endpoint must use https",
  );
  const request = new FetchRequest(url);
  request.timeout = timeoutMs;
  const provider = new JsonRpcProvider(request, chainId, {
    staticNetwork: chainId !== undefined,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  provider.pollingInterval = isLoopback(url) ? 250 : 4000;
  return provider;
}

// ethers retries HTTP 429 itself and then reports only "exceeded maximum retry limit".
const TRANSIENT =
  /timeout|timed out|ECONNRESET|ECONNREFUSED|EADDRNOTAVAIL|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|429|too many requests|rate limit|exceeded maximum retry limit|50[234]|bad gateway|service unavailable|header not found|unknown block|missing trie node|request failed/i;

export const isTransient = (error: unknown) =>
  TRANSIENT.test(
    String(
      (error as any)?.info?.error?.message ??
        (error as any)?.error?.message ??
        (error as any)?.shortMessage ??
        (error as any)?.message ??
        error,
    ),
  );

export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));

/** Retries transient network and rate-limit failures with backoff; anything else is thrown at once. */
export async function retry<T>(
  fn: () => Promise<T>,
  {
    attempts = 8,
    delayMs = 1000,
  }: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts || !isTransient(error)) throw error;
      await sleep(delayMs * Math.min(attempt, 8));
    }
  }
}

/** Runs `fn` over `items` with at most `limit` in flight, preserving order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index], index);
      }
    }),
  );
  return results;
}

/**
 * Reads state at `blockTag` (a receipt's block) or later, retrying while the
 * endpoint has not caught up. Behind a load balancer, the node answering may be
 * a block or two behind the one that returned the receipt, and an unpinned
 * `getCode` then returns `0x` for a contract that exists.
 */
export async function readAtOrAfter<T>(
  provider: JsonRpcProvider,
  blockTag: number,
  read: (blockTag: number) => Promise<T>,
  accept: (value: T) => boolean,
  label: string,
  { attempts = 20, delayMs = 2000 } = {},
): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if ((await provider.getBlockNumber()) >= blockTag) {
        const value = await read(blockTag);
        if (accept(value)) return value;
        last = value;
      }
    } catch (error) {
      if (!isTransient(error)) throw error;
      last = error;
    }
    await sleep(delayMs);
  }
  throw new Error(
    `${label}: no acceptable result at block ${blockTag} after ${attempts} attempts ` +
      `(last: ${String((last as any)?.message ?? last).slice(0, 120)}). The endpoint may be lagging.`,
  );
}

export type Target =
  | { kind: "live"; chainId: number; client: string }
  | {
      kind: "fork";
      chainId: number;
      client: string;
      hardfork: string;
      forkBlock: number;
      forkBlockHash: string;
    };

/** A loopback Anvil is a fork; anything else is a live chain, whatever its chain ID. */
export async function detectTarget(
  provider: JsonRpcProvider,
  url: string,
): Promise<Target> {
  const chainId = Number(
    BigInt(await retry(() => provider.send("eth_chainId", []))),
  );
  const client = String(
    await retry(() => provider.send("web3_clientVersion", [])),
  );
  if (!(isLoopback(url) && /anvil/i.test(client)))
    return { kind: "live", chainId, client };
  const info = await provider.send("anvil_nodeInfo", []);
  const forkBlock = Number(info.forkConfig?.forkBlockNumber ?? 0);
  assert.ok(info.forkConfig?.forkUrl, "This Anvil is not a fork");
  const block = await provider.getBlock(forkBlock);
  return {
    kind: "fork",
    chainId,
    client,
    hardfork: String(info.hardFork),
    forkBlock,
    forkBlockHash: block!.hash!,
  };
}

/** Re-read the preflight height on the endpoint that will use its observations. */
export async function assertPreflightBlock(
  provider: {
    getBlockNumber(): Promise<number>;
    getBlock(
      height: number,
    ): Promise<{ number: number; hash: string | null } | null>;
  },
  block: { number: number; hash: string },
  maxAge: number,
) {
  assert.ok(
    Number.isSafeInteger(maxAge) && maxAge >= 0,
    "Invalid preflight maximum age",
  );
  assert.ok(
    Number.isSafeInteger(block?.number) &&
      block.number >= 0 &&
      /^0x[0-9a-f]{64}$/i.test(block.hash),
    "Invalid preflight block identity; run preflight again",
  );
  let head;
  let canonical;
  try {
    head = await provider.getBlockNumber();
    if (head >= block.number) canonical = await provider.getBlock(block.number);
  } catch (cause) {
    throw new Error(
      "Cannot confirm the preflight block on this endpoint; run preflight again",
      { cause },
    );
  }
  assert.ok(
    head >= block.number,
    `Endpoint head ${head} is behind preflight block ${block.number}; run preflight again`,
  );
  assert.ok(
    head - block.number <= maxAge,
    `Preflight is ${head - block.number} blocks old (limit ${maxAge}); run preflight again`,
  );
  assert.ok(
    canonical?.number === block.number &&
      canonical.hash?.toLowerCase() === block.hash.toLowerCase(),
    `Preflight block ${block.number} is missing or has a different canonical hash; run preflight again`,
  );
}

/** Header fields Amsterdam (Glamsterdam) adds; Anvil 1.5.1 cannot execute those rules. */
const AMSTERDAM_HEADER = ["blockAccessListHash", "slotNumber"];

export type ChainRules = {
  block: { number: number; hash: string; gasLimit: bigint; baseFee: bigint };
  forkId?: string;
  activationTime?: number;
  next?: { activationTime: number; forkId?: string };
  amsterdamHeader: boolean;
};

/**
 * What rules the chain runs now: `eth_config` (EIP-7910) names the current
 * fork and any scheduled one; header fields corroborate it.
 */
export async function readChainRules(
  provider: JsonRpcProvider,
): Promise<ChainRules> {
  const block = await retry(() =>
    provider.send("eth_getBlockByNumber", ["latest", false]),
  );
  let config: any;
  try {
    config = await provider.send("eth_config", []);
  } catch {
    config = undefined;
  }
  return {
    block: {
      number: Number(BigInt(block.number)),
      hash: block.hash,
      gasLimit: BigInt(block.gasLimit),
      baseFee: BigInt(block.baseFeePerGas ?? 0),
    },
    forkId: config?.current?.forkId,
    activationTime: config?.current?.activationTime,
    next: config?.next
      ? {
          activationTime: Number(config.next.activationTime),
          forkId: config.next.forkId,
        }
      : undefined,
    // A field counts only with a value. An endpoint may return null before the fork.
    amsterdamHeader: AMSTERDAM_HEADER.some((field) => block[field] != null),
  };
}

/**
 * Problems with rehearsing under `hardfork` for this chain: a different fork
 * ID than the profile pins, Amsterdam header fields, or a fork scheduled
 * within `marginHours`.
 */
export function chainRuleProblems(
  rules: ChainRules,
  expected: { hardfork: string; forkId?: string },
  marginHours = 48,
  now = Date.now() / 1000,
) {
  const problems: string[] = [];
  if (expected.forkId && rules.forkId === undefined)
    problems.push(
      "The endpoint does not answer eth_config, so the chain's fork cannot be confirmed; use an endpoint that does",
    );
  else if (expected.forkId && rules.forkId !== expected.forkId)
    problems.push(
      `The chain reports fork ID ${rules.forkId}, not ${expected.forkId} (${expected.hardfork}). ` +
        `It has changed rules since the profile was pinned; rehearse under the new rules before deploying.`,
    );
  if (rules.amsterdamHeader && !/amsterdam/i.test(expected.hardfork))
    problems.push(
      `The chain's headers carry Amsterdam (Glamsterdam) fields, but the profile rehearses under ${expected.hardfork}. ` +
        `Gas measured on that fork would not match the chain.`,
    );
  if (rules.next && rules.next.activationTime < now + marginHours * 3600)
    problems.push(
      `The chain schedules a fork (ID ${rules.next.forkId ?? "unknown"}) at ${new Date(rules.next.activationTime * 1000).toISOString()}, ` +
        `within ${marginHours} hours. Deploy after it under its rules, or well before.`,
    );
  return problems;
}

export type SafePins = {
  version: string;
  singleton: string;
  proxyCodeHash: string;
  singletonCodeHash: string;
  /** Allowed fallback handlers; the zero address allows none. */
  fallbackHandlers: string[];
  minThreshold: number;
};

const SAFE_ABI = [
  "function VERSION() view returns (string)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
];
const SENTINEL = "0x0000000000000000000000000000000000000001";
const slotAddress = (word: string) => getAddress(`0x${word.slice(-40)}`);

/**
 * The pool manager Safe as MULTISIGS.md requires: the canonical proxy and singleton
 * runtimes, the pinned version, a threshold of at least two, no modules, no
 * transaction or module guard, and no fallback handler or the pinned one.
 */
export async function safeProblems(
  provider: JsonRpcProvider,
  safe: string,
  pins: SafePins | undefined,
  blockTag: number,
) {
  if (!pins) return ["The profile pins no Safe (deployment.safe)"];
  const problems: string[] = [];
  const code = await retry(() => provider.getCode(safe, blockTag));
  if (code === "0x")
    return [`Pool manager ${safe} has no code; it must be a Safe`];
  if (keccak256(code) !== pins.proxyCodeHash)
    problems.push(`Pool manager ${safe} is not the canonical Safe proxy`);
  const singleton = slotAddress(
    await retry(() => provider.getStorage(safe, 0, blockTag)),
  );
  if (singleton !== getAddress(pins.singleton))
    problems.push(
      `Pool manager Safe singleton is ${singleton}, not ${pins.singleton}`,
    );
  const singletonCode = await retry(() =>
    provider.getCode(singleton, blockTag),
  );
  if (keccak256(singletonCode) !== pins.singletonCodeHash)
    problems.push(`Safe singleton ${singleton} has unexpected code`);
  const contract = new Contract(safe, SAFE_ABI, provider);
  const at = { blockTag };
  const version = await retry(() => contract.VERSION(at));
  if (version !== pins.version)
    problems.push(
      `Pool manager Safe is version ${version}, not ${pins.version}`,
    );
  const threshold = Number(await retry(() => contract.getThreshold(at)));
  const owners: string[] = await retry(() => contract.getOwners(at));
  if (threshold < Math.max(2, pins.minThreshold) || owners.length < threshold)
    problems.push(
      `Pool manager Safe threshold ${threshold} of ${owners.length} is below ${Math.max(2, pins.minThreshold)}`,
    );
  const [modules] = await retry(() =>
    contract.getModulesPaginated(SENTINEL, 10, at),
  );
  if (modules.length)
    problems.push(`Pool manager Safe has modules: ${modules.join(", ")}`);
  for (const [slot, label] of [
    ["guard_manager.guard.address", "a transaction guard"],
    ["module_manager.module_guard.address", "a module guard"],
  ])
    if (
      slotAddress(
        await retry(() => provider.getStorage(safe, id(slot), blockTag)),
      ) !== ZeroAddress
    )
      problems.push(`Pool manager Safe has ${label}`);
  const handler = slotAddress(
    await retry(() =>
      provider.getStorage(
        safe,
        id("fallback_manager.handler.address"),
        blockTag,
      ),
    ),
  );
  if (!pins.fallbackHandlers.map((h) => getAddress(h)).includes(handler))
    problems.push(
      `Pool manager Safe fallback handler ${handler} is not pinned`,
    );
  return problems;
}

/** A storage-based proxy pin. The release profile selects the slot used by this proxy. */
export type DependencyPin = {
  name: string;
  address: string;
  codeHash?: string;
  implementation?: { slot: string; address: string; codeHash: string };
  requiredZeroGetters?: string[];
};

/** Check the proxy shell and the active implementation at the same block. */
export async function dependencyProblems(
  provider: JsonRpcProvider,
  dependencies: DependencyPin[],
  blockTag: number,
) {
  const problems: string[] = [];
  await mapLimit(
    dependencies,
    4,
    async ({
      name,
      address,
      codeHash,
      implementation,
      requiredZeroGetters,
    }) => {
      const code = await retry(() => provider.getCode(address, blockTag));
      if (code === "0x") problems.push(`${name} ${address} has no code`);
      else if (codeHash && keccak256(code) !== codeHash.toLowerCase())
        problems.push(
          `${name} ${address} has code ${keccak256(code)}, not the pinned ${codeHash}`,
        );
      for (const getter of requiredZeroGetters ?? []) {
        assert.match(getter, /^[a-zA-Z_][a-zA-Z0-9_]*\(\)$/);
        const result = await retry(() =>
          provider.call({
            to: address,
            data: id(getter).slice(0, 10),
            blockTag,
          }),
        );
        if (!/^0x0{64}$/.test(result))
          problems.push(`${name} ${address} requires ${getter} to return zero`);
      }
      if (implementation) {
        const word = await retry(() =>
          provider.getStorage(address, implementation.slot, blockTag),
        );
        if (
          !/^0x0{24}[a-fA-F0-9]{40}$/.test(word) ||
          slotAddress(word) !== getAddress(implementation.address)
        ) {
          problems.push(
            `${name} ${address} implementation differs from ${implementation.address}`,
          );
          return;
        }
        const runtime = await retry(() =>
          provider.getCode(implementation.address, blockTag),
        );
        if (
          runtime === "0x" ||
          keccak256(runtime) !== implementation.codeHash.toLowerCase()
        )
          problems.push(
            `${name} implementation ${implementation.address} has unexpected runtime`,
          );
      }
    },
  );
  return problems;
}

// ---------------------------------------------------------------------------
// Anvil

/** Foundry's anvil, never an older one that happens to come first on PATH. */
export function resolveAnvil(explicit?: string) {
  const candidates = [
    explicit,
    process.env.SEAL_ANVIL,
    resolve(homedir(), ".foundry/bin/anvil"),
    "anvil",
  ].filter((path): path is string => Boolean(path));
  for (const binary of candidates) {
    if (binary.includes("/") && !existsSync(binary)) continue;
    const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
    const version = result.stdout?.match(/Version:\s*(\d+)\.(\d+)\.(\d+)/);
    if (result.status !== 0 || !version) continue;
    const [major, minor, patch] = version.slice(1).map(Number);
    if (major * 1e6 + minor * 1e3 + patch < 1_005_001) continue;
    return { binary, version: `${major}.${minor}.${patch}` };
  }
  throw new Error(
    "Foundry anvil 1.5.1 or later is required (~/.foundry/bin/anvil); set SEAL_ANVIL or pass --anvil",
  );
}

export type Anvil = {
  url: string;
  version: string;
  pid?: number;
  stop: () => Promise<void>;
};

/** A mainnet fork under explicit rules. Anvil's default hardfork is not the chain's. */
export async function startAnvil({
  binary,
  version,
  forkUrl,
  forkBlock,
  hardfork,
  chainId,
  port,
  blockTime,
  extraArgs = [],
  env,
}: {
  binary: string;
  version: string;
  forkUrl: string;
  forkBlock: number;
  hardfork: string;
  chainId: number;
  port: number;
  blockTime?: number;
  /** Further Anvil flags, such as `--mixed-mining`. */
  extraArgs?: string[];
  /** Anvil's environment; a different `HOME` moves its fork cache (`~/.foundry/cache/rpc`). */
  env?: NodeJS.ProcessEnv;
}): Promise<Anvil> {
  const args = [
    "--fork-url",
    forkUrl,
    "--fork-block-number",
    String(forkBlock),
    "--hardfork",
    hardfork,
    "--chain-id",
    String(chainId),
    "--port",
    String(port),
    "--host",
    "127.0.0.1",
    "--retries",
    "10",
    "--fork-retry-backoff",
    "1000",
    "--timeout",
    "120000",
    ...(blockTime ? ["--block-time", String(blockTime)] : []),
    ...extraArgs,
  ];
  const child: ChildProcess = spawn(binary, args, {
    stdio: ["ignore", "ignore", "pipe"],
    ...(env ? { env } : {}),
  });
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const url = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((done) => child.once("exit", done));
    }
  };
  for (let attempt = 0; attempt < 240; attempt++) {
    if (child.exitCode !== null)
      throw new Error(`anvil exited: ${stderr.slice(0, 600)}`);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_chainId",
          params: [],
        }),
      });
      if (response.ok) return { url, version, pid: child.pid, stop };
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  await stop();
  throw new Error("anvil did not start within 60 seconds");
}

// ---------------------------------------------------------------------------
// Terminal prompts

function terminal() {
  let input: number;
  let output: number;
  try {
    input = openSync("/dev/tty", "r");
    output = openSync("/dev/tty", "w");
  } catch {
    throw new Error(
      "A terminal is required: passwords and confirmations are typed, never piped or read from the environment",
    );
  }
  const reader = new ReadStream(input);
  const writer = new WriteStream(output);
  const close = () => {
    reader.setRawMode(false);
    reader.destroy();
    writer.destroy();
    for (const fd of [input, output])
      try {
        closeSync(fd);
      } catch {
        // Already closed by the stream.
      }
  };
  return { reader, writer, close };
}

/** Reads one line from the controlling terminal; `hidden` does not echo it. */
export function prompt(question: string, hidden = false): Promise<string> {
  const { reader, writer, close } = terminal();
  writer.write(question);
  reader.setRawMode(true);
  return new Promise((resolveLine, reject) => {
    let line = "";
    reader.on("data", (chunk: Buffer) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") {
          writer.write("\n");
          close();
          return reject(new Error("Cancelled"));
        }
        if (char === "\r" || char === "\n") {
          writer.write("\n");
          close();
          return resolveLine(line);
        }
        if (char === "\u007f" || char === "\b") {
          if (line.length) {
            line = line.slice(0, -1);
            if (!hidden) writer.write("\b \b");
          }
          continue;
        }
        line += char;
        if (!hidden) writer.write(char);
      }
    });
  });
}
