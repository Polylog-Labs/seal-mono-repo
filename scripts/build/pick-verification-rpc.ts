/**
 * Picks the Sepolia RPC a hosted testnet build verifies its deployment through, when no private
 * one is set: the first of the config's public RPCs (its fallbacks, then its main URL) that
 * answers on Sepolia and serves the pool's deployment block. The install reads that block and
 * its receipt, and contract code and balances only at the latest block, so an ordinary full
 * node qualifies; no archive state is needed. A network can block one provider (a DNS filter
 * that intercepts its TLS, say); then the next one is tried.
 *
 * Prints the URL. Exits 1, naming each failure, when none qualifies.
 */
import { readFile } from "node:fs/promises";

interface Config {
  chainId: number;
  rpcUrl?: string;
  rpcFallbacks?: string[];
  sealPool: { deploymentBlock: number };
}

async function call(url: string, method: string, params: unknown[]) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (body.error) throw new Error(body.error.message ?? "RPC error");
  return body.result ?? null;
}

export async function pickVerificationRpc(config: Config) {
  const candidates = [
    ...new Set([...(config.rpcFallbacks ?? []), config.rpcUrl ?? ""]),
  ].filter(Boolean);
  const failures: string[] = [];
  for (const url of candidates) {
    try {
      const chainId = Number(await call(url, "eth_chainId", []));
      if (chainId !== config.chainId)
        throw new Error(`chain ${chainId}, not ${config.chainId}`);
      const block = await call(url, "eth_getBlockByNumber", [
        `0x${config.sealPool.deploymentBlock.toString(16)}`,
        false,
      ]);
      if (!block) throw new Error("no pool deployment block");
      return { url, failures };
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      failures.push(
        `${new URL(url).host}: ${cause ?? (error as Error).message}`,
      );
    }
  }
  return { url: undefined, failures };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.argv[2]) throw new Error("Pass a SealPool deployment JSON file.");
  const config = JSON.parse(await readFile(process.argv[2], "utf8")) as Config;
  const { url, failures } = await pickVerificationRpc(config);
  for (const failure of failures)
    process.stderr.write(`verification RPC skipped: ${failure}\n`);
  if (!url) {
    process.stderr.write(
      "No public Sepolia RPC that serves the pool's deployment block is reachable. Set SEAL_TESTNET_RPC_URL for the push.\n",
    );
    process.exit(1);
  }
  process.stdout.write(url);
}
