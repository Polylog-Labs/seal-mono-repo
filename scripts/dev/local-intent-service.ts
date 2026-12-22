import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import {
  ContractFactory,
  HDNodeWallet,
  JsonRpcProvider,
  Wallet,
  getBytes,
  hexlify,
  parseEther,
  toQuantity,
} from "ethers";
import { xwingPublicKey } from "@seal-pool/sdk";
import { relayerConfig } from "../relayer/prepare-relayer.ts";
import { assertLocalRpc, topUpLocalEth } from "../lib/local-funding.ts";
import { readArtifact } from "../lib/artifacts.ts";
import { startLocalPostgres, freePort } from "../lib/local-postgres.ts";
import {
  intentServiceBinary,
  repositoryRoot,
} from "../lib/intent-service-binary.ts";

const exec = promisify(execFile);

/** KoalaBear's modulus, 2^31 - 2^24 + 1. */
const KOALABEAR = 2_130_706_433;

/** A fee spending key in `SEAL_FEE_SPEND_KEY`'s form: eight uniform canonical elements. */
function feeSpendKey() {
  const elements: number[] = [];
  while (elements.length < 8) {
    const value = randomBytes(4).readUInt32BE() >>> 1;
    if (value < KOALABEAR) elements.push(value);
  }
  return elements.join(",");
}
export function localIntentConfig(config: any, url: string) {
  const result = {
    ...config,
    recoveryMode: "local",
    transferDelivery: "relayer",
    relayerUrl: url,
    relayerTransport: "private-queue",
    relayerDiscoverKey: true,
  };
  for (const key of [
    "archiveUrl",
    "archiveReplicas",
    "archiveWriteQuorum",
    "relayerSubmissionKey",
    "depositPermit",
  ])
    delete result[key];
  return result;
}

/** Starts the same Rust runtime used by operators, with owned local PostgreSQL and public Anvil keys. */
export async function startLocalIntentService(
  config: any,
  options: {
    directory: string;
    release?: boolean;
    port?: number;
    executorIndex?: number;
    intentPeers?: string[];
    /**
     * A mainnet fork: the executor holds exactly `executorWei`, no mock price feeds are deployed,
     * and `configure` sets the chain's own feeds and anything else, before the service starts.
     */
    fork?: {
      /** A fresh executor key: the test mnemonic's accounts carry code on mainnet. */
      executorKey: string;
      /** Run the measured release binary on this disposable fork. */
      serviceBinary?: string;
      executorWei: bigint;
      configure: (runtime: any) => void | Promise<void>;
      /** Further private environment entries, such as the reserve and solver keys. */
      env?: Record<string, string>;
    };
  },
) {
  if (!config.local || ![31337, 31338, 31339].includes(config.chainId))
    throw new Error("Local intent service requires an isolated Anvil chain.");
  assertLocalRpc(config.rpcUrl);
  const provider = new JsonRpcProvider(config.rpcUrl, undefined, {
    cacheTimeout: -1,
    batchMaxCount: 1,
  });
  let database: Awaited<ReturnType<typeof startLocalPostgres>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let log: Awaited<ReturnType<typeof open>> | undefined;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) =>
        child!.once("exit", () => resolve()),
      );
      child.kill("SIGTERM");
      const timer = setTimeout(() => child!.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    }
    await log?.close();
    await database?.stop();
    provider.destroy();
  };
  try {
    if (
      Number(await provider.send("eth_chainId", [])) !== config.chainId ||
      !String(await provider.send("web3_clientVersion", []))
        .toLowerCase()
        .includes("anvil")
    )
      throw new Error(
        "Local intent service requires the configured loopback Anvil.",
      );
    const head = await provider.getBlock("latest");
    const now = Math.floor(Date.now() / 1000);
    if (!head || head.timestamp > now + 30)
      throw new Error(
        "Restore the local chain snapshot after advancing its clock.",
      );
    if (head.timestamp < now - 60) {
      await provider.send("evm_setNextBlockTimestamp", [now]);
      await provider.send("evm_mine", []);
    }
    const wallet = options.fork
      ? new Wallet(options.fork.executorKey)
      : HDNodeWallet.fromPhrase(
          "test test test test test test test test test test test junk",
          undefined,
          `m/44'/60'/0'/0/${options.executorIndex ?? 9}`,
        );
    if (options.fork)
      await provider.send("anvil_setBalance", [
        wallet.address,
        toQuantity(options.fork.executorWei),
      ]);
    else
      await topUpLocalEth(
        provider,
        config.rpcUrl,
        wallet.address,
        parseEther("10"),
      );
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const secretsPath = join(options.directory, "local-keys.json");
    let secrets: Record<string, string>;
    try {
      secrets = JSON.parse(await readFile(secretsPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      secrets = Object.fromEntries(
        [
          "SEAL_QUOTE_KEY",
          "SEAL_ADMISSION_KEY",
          "SEAL_JOURNAL_KEY",
          "SEAL_SUBMISSION_SEED",
        ].map((name) => [name, randomBytes(32).toString("hex")]),
      );
      await writeFile(secretsPath, JSON.stringify(secrets) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
    }
    // The fee spending key of the hash-based pool: eight KoalaBear elements. Kept with the other
    // local secrets, so restarts keep the same fee notes.
    if (!secrets.SEAL_FEE_SPEND_KEY) {
      secrets.SEAL_FEE_SPEND_KEY = feeSpendKey();
      await writeFile(secretsPath, JSON.stringify(secrets) + "\n", {
        mode: 0o600,
      });
    }
    const runtime = {
      ...relayerConfig(config, {
        executor: wallet.address,
        submissionKey: hexlify(
          xwingPublicKey(
            getBytes(`0x${secrets.SEAL_SUBMISSION_SEED}`),
            "submission",
          ),
        ),
      }),
      nativeUsd: [] as {
        address: string;
        decimals: number;
        maxAgeSeconds: number;
      }[],
    };
    Object.assign(runtime, {
      intentPeers: options.intentPeers ?? [],
      mode: "profitable",
      overrides: {
        ...runtime.overrides,
        confirmations: 1,
        workDifficulty: 1,
        maxBlockAgeSeconds: 3600,
        dailyBudgetWei: parseEther("1000").toString(),
        rootCommitBudgetWei: parseEther("1000").toString(),
      },
    });
    const feedArtifact = await readArtifact(
      repositoryRoot,
      "LocalRelayPriceFeed",
    );
    const feeds = new Map<
      number,
      { address: string; decimals: number; maxAgeSeconds: number }
    >();
    const usd = async (price: number) => {
      if (!feeds.has(price)) {
        const feed = await new ContractFactory(
          feedArtifact.abi,
          feedArtifact.bytecode.object,
          await provider.getSigner(0),
        ).deploy(BigInt(price) * 100_000_000n);
        await feed.waitForDeployment();
        feeds.set(price, {
          address: await feed.getAddress(),
          decimals: 8,
          maxAgeSeconds: 3600,
        });
      }
      return [feeds.get(price)!];
    };
    if (options.fork) await options.fork.configure(runtime);
    else {
      runtime.nativeUsd = await usd(2000);
      const prices: Record<string, number> = {
        WETH: 2000,
        wstETH: 2400,
        XAUT: 2500,
        WBTC: 80000,
      };
      for (const [token, asset] of Object.entries<any>(runtime.assets))
        asset.usd = await usd(
          BigInt(token) === 0n ? 2000 : (prices[asset.symbol] ?? 1),
        );
    }
    const binary =
      options.fork?.serviceBinary ??
      (await intentServiceBinary(options.release));
    database = await startLocalPostgres(join(options.directory, "postgres"));
    const port = options.port ?? (await freePort());
    const url = `http://127.0.0.1:${port}`;
    Object.assign(runtime, { intentPublicUrl: url });
    const configPath = join(options.directory, "config.json");
    await writeFile(configPath, JSON.stringify(runtime, null, 2) + "\n", {
      mode: 0o600,
    });
    const env = {
      ...database.env,
      // The local executor stores its nonce lock under its home. Isolate it with this fork.
      HOME: options.directory,
      SEAL_RELAYER_CONFIG: configPath,
      SEAL_RPC_URL: config.rpcUrl,
      SEAL_DATABASE_URL: database.admin,
      SEAL_BIND: `127.0.0.1:${port}`,
      SEAL_JOURNAL_PATH: join(options.directory, "journal.json"),
      SEAL_EXECUTOR_PRIVATE_KEY: wallet.privateKey,
      SEAL_FEE_SPEND_KEY: secrets.SEAL_FEE_SPEND_KEY,
      SEAL_QUOTE_KEY: secrets.SEAL_QUOTE_KEY,
      SEAL_ADMISSION_KEY: secrets.SEAL_ADMISSION_KEY,
      SEAL_JOURNAL_KEY: secrets.SEAL_JOURNAL_KEY,
      SEAL_SUBMISSION_SEED: secrets.SEAL_SUBMISSION_SEED,
      ...options.fork?.env,
    };
    const run = (command: string) =>
      exec(binary, [command], { cwd: repositoryRoot, env, timeout: 60_000 });
    try {
      runtime.codeHashes = JSON.parse((await run("pin-code")).stdout);
      await writeFile(configPath, JSON.stringify(runtime, null, 2) + "\n", {
        mode: 0o600,
      });
      await run("delivery-migrate");
    } catch {
      throw new Error(
        "Local Rust service could not verify deployment pins or initialize delivery storage.",
      );
    }
    log = await open(join(options.directory, "intent-service.log"), "a", 0o600);
    child = spawn(binary, ["run"], {
      cwd: repositoryRoot,
      env,
      stdio: ["ignore", log.fd, log.fd],
    });
    let spawnError = false;
    child.on("error", () => {
      spawnError = true;
    });
    // A listening socket can precede a ready database. A timeout while reading either
    // response body is also a failed probe and the startup loop should try again.
    const probe = (path: string) =>
      fetch(url + path, { signal: AbortSignal.timeout(5_000) })
        .then((response) => (response.ok ? response.json() : undefined))
        .catch(() => undefined);
    for (let attempt = 0; attempt < 150; attempt++) {
      if (spawnError || child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          "Local Rust intent service exited; inspect its local log.",
        );
      const info = await probe("/relay/info");
      if (
        info?.transport === "private-queue" &&
        Number(info.chainId) === config.chainId &&
        info.pool?.toLowerCase() === config.sealPool.pool.toLowerCase() &&
        info.relayer?.toLowerCase() === wallet.address.toLowerCase()
      ) {
        const health = await probe("/archive/health");
        if (health?.readable && health.writable)
          return {
            url,
            config: localIntentConfig(config, url),
            runtime,
            get database() {
              return database!;
            },
            restart: async ({
              restore,
              rpcUrl = env.SEAL_RPC_URL,
            }: {
              restore?: () => Promise<
                Awaited<ReturnType<typeof startLocalPostgres>>
              >;
              rpcUrl?: string;
            } = {}) => {
              assertLocalRpc(rpcUrl);
              if (stopped) throw new Error("Local service already stopped");
              if (child?.exitCode === null && child.signalCode === null) {
                const exited = new Promise<void>((resolve) =>
                  child!.once("exit", () => resolve()),
                );
                child.kill("SIGTERM");
                await exited;
              }
              // With the only signer stopped, a recovery drill can replace the database while
              // retaining the executor, its journal and the deployment configuration.
              if (restore) {
                const recovered = await restore();
                await database!.stop();
                database = recovered;
                env.SEAL_DATABASE_URL = recovered.admin;
                env.SSL_CERT_FILE = recovered.env.SSL_CERT_FILE;
              }
              env.SEAL_RPC_URL = rpcUrl;
              child = spawn(binary, ["run"], {
                cwd: repositoryRoot,
                env,
                stdio: ["ignore", log!.fd, log!.fd],
              });
              for (let i = 0; i < 150; i++) {
                if (child.exitCode !== null || child.signalCode !== null)
                  throw new Error("Restarted relayer exited");
                const healthy = await fetch(`${url}/relay/info`, {
                  signal: AbortSignal.timeout(1000),
                }).then(
                  (r) => r.ok,
                  () => false,
                );
                if (healthy) return;
                await new Promise((resolve) => setTimeout(resolve, 200));
              }
              throw new Error("Restarted relayer not ready");
            },
            stop,
          };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("Local Rust intent service did not become ready.");
  } catch (error) {
    await stop();
    throw error;
  }
}
