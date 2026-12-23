import stableProfile from "../../config/maker.usdc-usdt.ethereum.json" with { type: "json" };
import { rehearsalPool, type RehearsalFork } from "./rehearsal-fork.ts";
import { ethereumRelayOracles } from "./ethereum-relay-oracles.ts";
/** Deploy SealPool, fund local accounts and start the Rust relayer on an Anvil mainnet fork. */
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  AbiCoder,
  Contract,
  HDNodeWallet,
  JsonRpcProvider,
  Wallet,
  keccak256,
  parseEther,
  parseUnits,
  toBeHex,
  toQuantity,
} from "ethers";
import { redactUrl, resolveAnvil, startAnvil } from "./deploy-chain.ts";
import { repositoryRoot } from "./intent-service-binary.ts";
import {
  batchArtifacts,
  batchBinaries,
  checkSettlementBinaries,
  type AppBinaries,
  type BatchRehearsal,
} from "./batch-qualification.ts";
import { freePort } from "./local-postgres.ts";
import { startPositionWeb } from "./position-environment.ts";
import { deployLocalSealPool, sealListings } from "./seal-deployment.ts";
import { marginPlan, readMarginArtifacts } from "./margin-deployment.ts";
import { productionProfile } from "./production-profile.ts";
import { startLocalIntentService } from "../dev/local-intent-service.ts";

const exec = promisify(execFile);
export const FORK_CHAIN_ID = 31337;
const MNEMONIC = "test test test test test test test test test test test junk";

export const MAINNET = {
  aavePool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
  uniswapFactory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  swapRouter02: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  ethUsd: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
  weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  wstETH: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
};

/** Registered tokens, and what each funded account receives. */
export const FORK_ASSETS = [
  {
    symbol: "USDC",
    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    decimals: 6,
    stablecoin: true,
    fund: "1000000",
  },
  {
    symbol: "USDT",
    address: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    decimals: 6,
    stablecoin: true,
    fund: "1000000",
  },
  {
    symbol: "DAI",
    address: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    decimals: 18,
    stablecoin: true,
    fund: "1000000",
  },
  {
    symbol: "WETH",
    address: MAINNET.weth,
    decimals: 18,
    stablecoin: false,
    fund: "1000",
  },
  {
    symbol: "wstETH",
    address: MAINNET.wstETH,
    decimals: 18,
    stablecoin: false,
    fund: "500",
  },
  {
    symbol: "WBTC",
    address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
    decimals: 8,
    stablecoin: false,
    fund: "20",
  },
] as const;

/**
 * Anvil's public test accounts by role. 1 to 3 are the web app's local test accounts;
 * 4 is the RFQ maker; 5 to 8 are free for scripts (the smoke test takes 5 to 7).
 */
export const ROLES = {
  deployer: 0,
  web: [1, 2, 3],
  maker: 4,
  free: [5, 6, 7, 8],
};
/** The private key of Anvil test account `index`. Public test keys: never fund them on a live chain. */
export const devKey = (index: number) =>
  HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`)
    .privateKey;

export type MakerMode = "live" | "paper" | "off";

export interface ForkOptions {
  maker?: MakerMode;
  /** Add the independent margin adapters to a fresh local app fixture. */
  margin?: boolean;
  /** Enable timing evidence for synthetic, loopback batch rehearsals only. */
  traceBatchTiming?: boolean;
  /** Rehearse the Ethereum stablecoin profile with local wallets and Aave deposits. */
  stableMaker?: boolean;
  /** Clone this verified deployment on a private child fork for settlement tests. */
  rehearsal?: RehearsalFork;
  /** Directory of the executables recorded when preparing this deployment. */
  rehearsalBinaries?: string;
  /** Exercise specified service and prover binaries in a headless gas or timing run. */
  batchRehearsal?: BatchRehearsal;
  /** CLI, relayer and batch prover for a separate app fork with a live maker. */
  appBinaries?: AppBinaries;
  /** Upstream mainnet RPC; defaults to `ETHEREUM_MAINNET_RPC`, else the Ethereum profile's public RPC. */
  upstream?: string;
  /**
   * An archive mainnet RPC the maker's reference prices and the app's market quote read at the
   * fork block (`fork.marketRpcUrl`). Without it they run through Anvil, which fetches a cold
   * pool's state one storage slot at a time: a quote of an empty fee tier walks every tick
   * bitmap word (WBTC/wstETH at 0.01% reads about 4,000 slots) and holds the fork for minutes.
   */
  marketRpc?: string;
  /** A separate wallet network for interactive MetaMask testing. */
  chainId?: 31337 | 31339;
  /** Fork block; defaults to the upstream head less two. A fixed block reuses Anvil's fork cache. */
  block?: number;
  /** 0 picks a free port. */
  rpcPort?: number;
  webPort?: number;
  /** Skip the web app (headless tests). */
  web?: boolean;
  /** Set to false for ETH-only tests to skip ERC-20 balance setup. */
  fundTokens?: boolean;
  /**
   * Quote from config/measured-gas.json (the default), or from `actionGas` alone while
   * `just measure-gas` measures (`SEAL_MEASURED_GAS=off`).
   */
  measuredGas?: boolean;
  /** Compile the local service with the release profile for timing and gas runs. */
  releaseRelayer?: boolean;
  log?: (line: string) => void;
}

const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

/** Sets ERC-20 balances by storage writes, remembering each token's balance slot. */
function tokenFunder(rpc: JsonRpcProvider) {
  const slots = new Map<string, { slot: number; vyper: boolean }>();
  const coder = AbiCoder.defaultAbiCoder();
  const key = (account: string, slot: number, vyper: boolean) =>
    keccak256(
      vyper
        ? coder.encode(["uint256", "address"], [slot, account])
        : coder.encode(["address", "uint256"], [account, slot]),
    );
  return async (token: string, account: string, amount: bigint) => {
    const contract = new Contract(token, ERC20, rpc);
    const known = slots.get(token);
    const candidates = known
      ? [known]
      : Array.from({ length: 64 }, (_, slot) => [
          { slot, vyper: false },
          { slot, vyper: true },
        ]).flat();
    for (const candidate of candidates) {
      const location = key(account, candidate.slot, candidate.vyper);
      const previous = await rpc.send("eth_getStorageAt", [
        token,
        location,
        "latest",
      ]);
      await rpc.send("anvil_setStorageAt", [
        token,
        location,
        toBeHex(amount, 32),
      ]);
      if ((await contract.balanceOf(account)) === amount) {
        slots.set(token, candidate);
        return;
      }
      await rpc.send("anvil_setStorageAt", [token, location, previous]);
    }
    throw new Error(`No balance slot found for ${token}`);
  };
}

/** Whether Aave V3 lists `token` as an active, unfrozen, unpaused reserve with an aToken. */
export async function aaveReserve(
  rpc: JsonRpcProvider,
  aavePool: string,
  token: string,
) {
  const data = await rpc.call({
    to: aavePool,
    data:
      "0x35ea6a75" +
      AbiCoder.defaultAbiCoder().encode(["address"], [token]).slice(2),
  });
  const words = AbiCoder.defaultAbiCoder().decode(
    Array(15).fill("uint256"),
    data,
  );
  const configuration = BigInt(words[0]);
  const aToken = BigInt(words[8]);
  const bit = (n: number) => ((configuration >> BigInt(n)) & 1n) === 1n;
  const supplyCap = (configuration >> 116n) & ((1n << 36n) - 1n);
  return {
    live: aToken !== 0n && bit(56) && !bit(57) && !bit(60),
    supplyCap,
  };
}

const defaultCli = resolve(repositoryRoot, "seal-cli/target/release/seal");

/** Runs `seal --json` for one account and returns its `data`. */
export async function sealCli(
  account: { key: string; db: string; deployment: string; cli?: string },
  args: string[],
  timeout = 600_000,
) {
  const result = await exec(
    account.cli ?? defaultCli,
    [
      "--json",
      "--config",
      account.deployment,
      "--key-file",
      account.key,
      "--db",
      account.db,
      ...args,
    ],
    { cwd: repositoryRoot, timeout, maxBuffer: 16 * 1024 * 1024 },
  ).catch((error) => error);
  let value: any;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `seal ${args.slice(0, 2).join(" ")}: ${String(result.stderr ?? result.message).slice(0, 400)}`,
    );
  }
  if (!value.ok)
    throw new Error(
      `seal ${args.slice(0, 2).join(" ")}: ${value.error?.message ?? "failed"}`,
    );
  return value.data;
}

/** A `seal` account for an Anvil test account: its key file, wallet database and deployment. */
export async function sealAccount(
  directory: string,
  index: number,
  deployment: unknown,
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const key = join(directory, "account.key");
  const db = join(directory, "wallet.sqlite3");
  const path = join(directory, "deployment.json");
  await writeFile(key, devKey(index) + "\n", { mode: 0o600 });
  await writeFile(path, JSON.stringify(deployment, null, 2) + "\n");
  return {
    key,
    db,
    deployment: path,
    address: new Wallet(devKey(index)).address,
  };
}

/**
 * The deployment as `seal` reads it: the web configuration without the relayer, so it sends its own
 * transactions. It keeps the `sealPool` section, the hash-based stack's addresses and positions.
 */
export function cliDeployment(config: any) {
  const {
    relayerUrl,
    relayerSubmissionKey,
    relayerTransport,
    relayerDiscoverKey,
    transferDelivery,
    ...rest
  } = config;
  return rest;
}

export async function startForkEnvironment(
  directory: string,
  options: ForkOptions = {},
) {
  const { rehearsal, appBinaries } = options;
  if (
    appBinaries &&
    (options.web === false ||
      options.maker === "off" ||
      rehearsal ||
      options.batchRehearsal)
  )
    throw new Error("Use wallet binaries on the app fork only");
  if (
    options.batchRehearsal &&
    (rehearsal || options.maker !== "off" || options.web !== false)
  )
    throw new Error(
      "Use dedicated batch binaries only on a headless fork with the maker off",
    );
  const chainId = options.chainId ?? FORK_CHAIN_ID;
  if (
    rehearsal &&
    (chainId !== FORK_CHAIN_ID ||
      options.web !== false ||
      options.maker !== "off" ||
      options.block !== undefined ||
      options.upstream !== undefined ||
      options.marketRpc !== undefined ||
      options.measuredGas === false)
  )
    throw new Error(
      "Use a headless settlement rehearsal without fork overrides",
    );
  if (![31337, 31339].includes(chainId))
    throw new Error("Use a local Ethereum fork chain ID (31337 or 31339).");
  const binaries = rehearsal
    ? batchBinaries(options.rehearsalBinaries)
    : (options.batchRehearsal ?? appBinaries);
  if (rehearsal && binaries)
    checkSettlementBinaries(rehearsal, await batchArtifacts(binaries));
  const log = options.log ?? ((line: string) => console.log(line));
  const started = performance.now();
  const step = (line: string) =>
    log(
      `[${((performance.now() - started) / 1000).toFixed(1).padStart(5)}s] ${line}`,
    );
  const profile = JSON.parse(
    await readFile(
      resolve(
        repositoryRoot,
        "seal-pool/packages/contracts/deployments/profiles/ethereum.json",
      ),
      "utf8",
    ),
  );
  const upstream =
    options.upstream ?? process.env.ETHEREUM_MAINNET_RPC ?? profile.publicRpc;
  step(
    `Upstream ${redactUrl(upstream)} (${options.upstream ? "--upstream" : process.env.ETHEREUM_MAINNET_RPC ? "ETHEREUM_MAINNET_RPC" : "profile publicRpc"})`,
  );
  const sealBuild =
    appBinaries || options.maker === "off"
      ? Promise.resolve()
      : exec(
          "cargo",
          [
            "+1.94.1",
            "build",
            "--release",
            "--locked",
            "--manifest-path",
            resolve(repositoryRoot, "seal-cli/Cargo.toml"),
          ],
          {
            cwd: repositoryRoot,
            timeout: 1_800_000,
            maxBuffer: 16 * 1024 * 1024,
          },
        ).catch(() => {
          throw new Error(
            "Build seal-cli with Rust 1.94.1 (cargo build --release --manifest-path seal-cli/Cargo.toml), or start with --maker off",
          );
        });
  sealBuild.catch(() => {});
  // Ports are settled before anything starts. A busy web port falls back to a free one; an
  // explicit RPC port must be free, since a browser wallet may already point at it.
  const free = (port: number) =>
    new Promise<boolean>((done) => {
      const server = createServer();
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
    });
  let webPort = options.web === false ? 0 : options.webPort || 0;
  if (webPort && !(await free(webPort))) {
    const fallback = await freePort();
    step(
      `Port ${webPort} is in use; the web app takes ${fallback} instead (choose one with --port).`,
    );
    webPort = fallback;
  } else if (options.web !== false && !webPort) webPort = await freePort();
  if (options.rpcPort && !(await free(options.rpcPort)))
    throw new Error(
      `RPC port ${options.rpcPort} is in use; choose another with --rpc-port.`,
    );
  // Everything but Anvil's fork cache is per run: each suite starts with its own state.
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(directory))
    if (entry !== "anvil-home")
      await rm(join(directory, entry), { recursive: true, force: true });
  const home = join(directory, "anvil-home");
  await mkdir(home, { recursive: true, mode: 0o700 });

  const source = new JsonRpcProvider(upstream, 1, {
    staticNetwork: true,
    batchMaxCount: 1,
  });
  const forkBlock =
    rehearsal?.origin.number ??
    options.block ??
    (await source.getBlockNumber()) - 2;
  source.destroy();
  const rpcPort = options.rpcPort || (await freePort());
  const anvil = await startAnvil({
    ...resolveAnvil(),
    forkUrl: upstream,
    forkBlock,
    hardfork: profile.deployment.hardfork,
    chainId,
    port: rpcPort,
    // Mine transactions immediately, with empty blocks at Ethereum slot intervals. Cold fork
    // reads during simulation must have a realistic window before the signing snapshot expires.
    blockTime: 12,
    extraArgs: ["--mixed-mining", "--silent"],
    env: { PATH: process.env.PATH, HOME: home },
  });
  const rpcUrl = anvil.url;
  const rpc = new JsonRpcProvider(rpcUrl, chainId, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  rpc.pollingInterval = 100;
  let service: Awaited<ReturnType<typeof startLocalIntentService>> | undefined;
  let vite: Awaited<ReturnType<typeof startPositionWeb>> | undefined;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await service?.stop();
    } finally {
      await vite?.close();
      rpc.destroy();
      await anvil.stop();
      await rm(join(directory, "stack.json"), { force: true });
    }
  };
  try {
    const forkHash = (await rpc.getBlock(forkBlock))!.hash!;
    step(
      `Anvil ${anvil.version} forked block ${forkBlock} at ${rpcUrl} (chain ${chainId})`,
    );

    const verified = rehearsal && (await rehearsalPool(rehearsal, rpc));
    if (verified) {
      // Anvil restores blocks and receipts without its fee history cache.
      // Produce a complete local window for the relayer's FEE_HISTORY_BLOCKS.
      await rpc.send("anvil_mine", ["0xa"]);
    }
    // Public test keys carry EIP-7702 delegations on mainnet; here they are plain, funded EOAs.
    const accounts = Array.from(
      { length: 10 },
      (_, i) => new Wallet(devKey(i)).address,
    );
    await Promise.all(
      accounts.map(async (account) => {
        await rpc.send("anvil_setCode", [account, "0x"]);
        await rpc.send("anvil_setBalance", [
          account,
          toQuantity(parseEther("10000")),
        ]);
      }),
    );

    async function deployFixture() {
      const listed = await Promise.all(
        FORK_ASSETS.map(async (asset) => {
          const reserve = await aaveReserve(
            rpc,
            MAINNET.aavePool,
            asset.address,
          );
          return {
            symbol: asset.symbol,
            address: asset.address,
            decimals: asset.decimals,
            modes: reserve.live
              ? (["idle", "aave"] as ("idle" | "aave")[])
              : (["idle"] as ("idle" | "aave")[]),
          };
        }),
      );
      step(
        `Fork markets: ${listed.map((t) => `${t.symbol} ${t.modes.join("/")}`).join(", ")}`,
      );
      step("Deploying SealPool and its adapters…");
      const sealPool = await deployLocalSealPool(rpc, repositoryRoot, {
        listings: sealListings(
          listed.map(({ symbol, address, decimals, modes }) => ({
            symbol,
            address,
            decimals,
            modes,
          })),
          MAINNET.weth,
        ),
        aavePool: MAINNET.aavePool,
        weth: MAINNET.weth,
      });
      const sealGas = sealPool.journal.reduce(
        (sum, entry) => sum + BigInt(entry.gas ?? 0),
        0n,
      );
      step(
        `SealPool ${sealPool.contracts.pool}: ${sealPool.journal.length} contracts (${sealGas.toLocaleString()} gas); ${sealPool.config.positions.length} positions (${sealPool.config.positions.map((p) => `${p.symbol}${p.mode === "aave" ? " Aave" : ""}`).join(", ")})`,
      );
      return sealPool;
    }
    const sealPool = verified ?? (await deployFixture());
    const poolAddress = sealPool.contracts.pool;
    const positions = sealPool.config.positions;
    // Never change token balances on a restored rehearsal.
    if (!rehearsal && options.fundTokens !== false) {
      const fund = tokenFunder(rpc);
      const funded = [...ROLES.web, ROLES.maker, ...ROLES.free];
      // The first account finds each token's balance slot; the rest reuse it.
      await Promise.all(
        FORK_ASSETS.map(async (asset) => {
          const amount = parseUnits(asset.fund, asset.decimals);
          await fund(asset.address, accounts[funded[0]], amount);
          await Promise.all(
            funded
              .slice(1)
              .map((i) => fund(asset.address, accounts[i], amount)),
          );
        }),
      );
      step(
        `Funded accounts ${funded.join(", ")} with 10000 ETH and ${FORK_ASSETS.map((a) => `${a.fund} ${a.symbol}`).join(", ")}`,
      );
    }

    const config: any = {
      version: 1,
      local: true,
      deploymentId: `fork-${poolAddress.toLowerCase()}`,
      chainId,
      chainName: chainId === 31339 ? "SEAL Ethereum Fork" : "Ethereum fork",
      fork: {
        chainId: 1,
        blockNumber: forkBlock,
        blockHash: forkHash,
        ...(options.marketRpc && { marketRpcUrl: options.marketRpc }),
      },
      accounts: ROLES.web.map((i) => accounts[i]),
      rpcUrl,
      pool: poolAddress,
      aavePool: MAINNET.aavePool,
      sealPool: sealPool.config,
      codeHashes: sealPool.config.codeHashes,
    };
    if (options.margin) {
      if (rehearsal || !webPort)
        throw new Error("Margin tests require a fresh app fork.");
      const deployer = await rpc.getSigner(ROLES.deployer);
      const plan = marginPlan(
        await readMarginArtifacts(repositoryRoot),
        {
          ...productionProfile("ethereum"),
          poolManager: config.sealPool.poolManager,
        },
        poolAddress,
        deployer.address,
        await deployer.getNonce(),
        chainId,
      );
      const deployed = await plan.deploy(async (role, _kind, request) => {
        const receipt = await (await deployer.sendTransaction(request)).wait();
        if (!receipt?.status) throw new Error("Failed to deploy " + role);
        return receipt;
      });
      config.sealPool = {
        ...config.sealPool,
        marginAdapters: [deployed.config],
      };
      step("Deployed the optional margin adapters and USDC sponsor");
    }
    const relayerPort = await freePort();
    const maker = await prepareMaker(directory, {
      mode: options.maker ?? "live",
      stableMaker: options.stableMaker,
      config,
      step,
      cli: appBinaries?.cli ?? defaultCli,
      sealBuild,
    });
    const feeds = ethereumRelayOracles(7 * 86_400);
    step("Starting the Rust intent service for the hash-based pool…");
    service = await startLocalIntentService(config, {
      release: options.releaseRelayer,
      directory: join(directory, "service"),
      port: relayerPort,
      fork: {
        executorKey: Wallet.createRandom().privateKey,
        serviceBinary: binaries?.service,
        executorWei: parseEther("100"),
        env: {
          ...(options.measuredGas === false
            ? { SEAL_MEASURED_GAS: "off" }
            : {}),
          SEAL_SOLVER_PRIVATE_KEY: devKey(9),
          ...(options.traceBatchTiming ? { SEAL_BATCH_REHEARSAL: "1" } : {}),
          ...(maker ? { SEAL_MAKER_CONFIG: maker.file } : {}),
        },
        configure: (runtime) => {
          if (binaries) runtime.batch = binaries.batch;
          runtime.intentAdapter = config.sealPool.intentAdapter;
          runtime.depositAdapter = config.sealPool.depositAdapter;
          runtime.depositAddressFactory = config.sealPool.depositAddressFactory;
          runtime.rfq = { adapter: config.sealPool.rfqAdapter };
          runtime.solver = {
            contract: config.sealPool.routeSolver,
            swapRouter: MAINNET.swapRouter02,
            quoter: MAINNET.quoterV2,
            via: [MAINNET.weth, FORK_ASSETS[0].address, FORK_ASSETS[1].address],
            pollSeconds: 5,
            maxFeePerGasWei: "100000000000",
          };
          runtime.nativeUsd = feeds.nativeUsd;
          for (const [token, asset] of Object.entries<any>(runtime.assets)) {
            const oracle = feeds.assets[asset.underlying.toLowerCase()];
            if (!oracle) {
              delete runtime.assets[token];
              step(
                `Self-paid only: ${asset.symbol} has no Ethereum fee policy.`,
              );
              continue;
            }
            if (oracle.decimals !== asset.decimals)
              throw new Error(`Fee token decimals differ for ${asset.symbol}`);
            asset.usd = oracle.usd;
          }
          runtime.overrides.maxFeePerGasWei = "100000000000";
        },
      },
    });
    Object.assign(config, service.config, {
      relayerSubmissionKey: service.runtime.submissionKey,
      relayerDiscoverKey: false,
    });
    await writeFile(
      join(directory, "config.json"),
      JSON.stringify(config, null, 2) + "\n",
    );
    step(`Intent service at ${service.url}`);

    if (webPort) {
      vite = await startPositionWeb(() => config, webPort);
      step(`Web app at http://127.0.0.1:${webPort}/`);
    }
    const stack = {
      version: 1,
      pid: process.pid,
      anvilPid: anvil.pid,
      upstream: redactUrl(upstream),
      forkBlock,
      forkHash,
      rpcUrl,
      relayerUrl: service.url,
      executor: service.runtime.executor,
      webUrl: webPort ? `http://127.0.0.1:${webPort}/` : undefined,
      chainId,
      pool: poolAddress,
      deploymentBlock: sealPool.config.deploymentBlock,
      intents: sealPool.contracts.intentAdapter,
      depositAdapter: sealPool.contracts.depositAdapter,
      routeSolver: sealPool.contracts.routeSolver,
      rfqAdapter: sealPool.contracts.rfqAdapter,
      sealPool: {
        ...sealPool.contracts,
        deploymentBlock: sealPool.config.deploymentBlock,
        positions: sealPool.config.positions.length,
      },
      positions,
      accounts: Object.fromEntries(accounts.map((a, i) => [i, a])),
      maker: maker && {
        mode: maker.mode,
        stable: Boolean(options.stableMaker),
        address: maker.address,
        status: maker.status,
      },
      postgres: join(directory, "service/postgres/data"),
      // What `dev:fork:clean` stops if this launcher died without stopping them.
      processes: await childProcesses(),
      startupSeconds: Math.round((performance.now() - started) / 100) / 10,
    };
    await writeFile(
      join(directory, "stack.json"),
      JSON.stringify(stack, null, 2) + "\n",
    );
    return {
      config,
      sealPool,
      rpc,
      service,
      vite,
      stack,
      accounts,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

const MAKER_INVENTORY = {
  ETH: "400",
  USDC: "600000",
  USDT: "600000",
  DAI: "600000",
  WETH: "220",
  wstETH: "300",
  WBTC: "16",
} as const;

/** Fund one idle position per asset, and quote from every registered position. */
export function forkMakerMarkets(config: {
  fork?: { blockNumber: number; marketRpcUrl?: string };
  sealPool: {
    positions: {
      id: string;
      mode: string;
      symbol: string;
      token: string;
      decimals: number;
    }[];
  };
}) {
  const { positions } = config.sealPool;
  const idle = positions.filter((position) => position.mode === "idle");
  const oracles = ethereumRelayOracles(7 * 86_400);
  const native = oracles.nativeUsd;
  return {
    inventory: idle.map((position) => ({
      position,
      amount: parseUnits(
        MAKER_INVENTORY[position.symbol as keyof typeof MAKER_INVENTORY],
        position.decimals,
      ),
    })),
    pairs: positions.flatMap((sell) =>
      idle
        .filter((buy) => sell.symbol !== buy.symbol)
        .map((buy) => ({ sellPosition: sell.id, buyPosition: buy.id })),
    ),
    prices: {
      source: "uniswap",
      quoter: MAINNET.quoterV2,
      weth: MAINNET.weth,
      poolFee: 500,
      ...(config.fork?.marketRpcUrl && {
        referenceRpcUrl: config.fork.marketRpcUrl,
        referenceBlock: config.fork.blockNumber,
      }),
      feeTiers: [100, 500, 3000, 10000],
      via: [MAINNET.weth, FORK_ASSETS[0].address],
      toleranceBps: 300,
      maxAgeSecs: 86400,
      feeds: idle.map(({ token, symbol }) => ({
        token,
        oracle:
          symbol === "ETH" || symbol === "WETH"
            ? native
            : oracles.assets[token.toLowerCase()].usd,
      })),
    },
    gas: { enabled: true, ethUsdFeed: native[0].address, maxShareBps: 200 },
  };
}

/** A live fork maker deposits inventory and proves RFQ legs with the CLI wallet. */
async function prepareMaker(
  directory: string,
  context: {
    mode: MakerMode;
    stableMaker?: boolean;
    config: any;
    step: (line: string) => void;
    cli: string;
    sealBuild: Promise<unknown>;
  },
) {
  const { mode, config, step, cli } = context;
  if (mode === "off") return undefined;
  await context.sealBuild;
  const folder = join(directory, "maker");
  const account = {
    ...(await sealAccount(folder, ROLES.maker, cliDeployment(config))),
    cli,
  };
  // The wallet holds one account, created from fresh words beside its database; every later
  // `seal` command and the maker runtime open it from that database.
  await sealCli(account, [
    "account",
    "new",
    "--words-out",
    join(folder, "maker-words.txt"),
  ]);
  const markets = forkMakerMarkets(config);
  const inventory = context.stableMaker
    ? stableProfile.paperInventory.map(({ position: id }) => {
        const position = config.sealPool.positions.find(
          (p: { id: string }) => BigInt(p.id) === BigInt(id),
        );
        if (!position || position.mode !== "aave" || position.decimals !== 6)
          throw new Error("Missing Ethereum stablecoin position");
        return { position, amount: parseUnits("100000", position.decimals) };
      })
    : markets.inventory;
  if (mode === "live") {
    // In four notes per position: a trade in flight holds the smallest note that covers it,
    // whole, so a maker with one note fills one trade at a time.
    const NOTES = 4n;
    for (const { position, amount } of inventory)
      for (let note = 0n; note < NOTES; note++)
        await sealCli(account, [
          "deposit",
          position.id,
          (amount / NOTES).toString(),
          "--min-shares",
          "1",
          "--execute",
        ]);
    const balance = await sealCli(account, ["balance"]);
    step(
      `RFQ maker inventory deposited with seal: ${balance.balances
        .filter((row: any) => BigInt(row.shares) > 0n)
        .map((row: any) => `${row.shares} ${row.position.symbol} shares`)
        .join(", ")}`,
    );
  }
  const statusPort = await freePort();
  const file = join(folder, "maker.json");
  await writeFile(
    file,
    JSON.stringify(
      {
        ...(context.stableMaker
          ? stableProfile
          : {
              spreadBps: 30,
              minEdgeBps: 2,
              gas: markets.gas,
              minShares: "1",
              maxShares: (10n ** 30n).toString(),
              // A taker refuses a settlement deadline more than three minutes away
              // (`RFQ_MAX_SETTLE_SECONDS`), and the maker refuses to start with one.
              quoteValiditySecs: 120,
              deadlineSecs: 180,
              pairs: markets.pairs,
              prices: markets.prices,
              ...(mode === "paper"
                ? {
                    paperInventory: inventory.map(({ position, amount }) => ({
                      position: position.id,
                      shares: amount.toString(),
                    })),
                  }
                : {}),
            }),
        // All endpoints, keys, inventory and proving paths are local to this fork.
        paper: mode === "paper",
        rpcUrl: config.rpcUrl,
        status: `127.0.0.1:${statusPort}`,
        cli,
        deployment: account.deployment,
        db: account.db,
        keyFile: account.key,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  return {
    mode,
    file,
    address: account.address,
    status: `http://127.0.0.1:${statusPort}/maker/status`,
  };
}

/** This launcher's child processes (Anvil, the intent service, the maker), by PID and command line. */
async function childProcesses() {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,command="]);
  return stdout
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(
      (m): m is RegExpMatchArray =>
        !!m && Number(m[2]) === process.pid && !m[3].startsWith("ps "),
    )
    .map((m) => ({ pid: Number(m[1]), command: m[3] }));
}

export function describeAccounts(accounts: string[]) {
  const roles: Record<number, string> = {
    0: "deployer and pool manager",
    1: "web test account 1",
    2: "web test account 2",
    3: "web test account 3",
    4: "RFQ maker",
  };
  return accounts.map(
    (address, index) =>
      `  ${index}  ${address}  ${devKey(index)}  ${roles[index] ?? "free"}`,
  );
}

export const assetsLine = () =>
  FORK_ASSETS.map((a) => `${a.fund} ${a.symbol}`).join(", ");
