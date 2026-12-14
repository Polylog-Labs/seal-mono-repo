/** Deploy the reviewed hash-based stack on Sepolia and write its public connection records. */
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  Contract,
  ContractFactory,
  type TransactionRequest,
  Wallet,
  formatEther,
  getCreateAddress,
  keccak256,
  parseUnits,
} from "ethers";
import {
  connect,
  detectTarget,
  isLoopback,
  readChainRules,
  retry,
  sleep,
} from "../lib/deploy-chain.ts";
import { DeploymentJournal, lockDeploymentRun } from "../lib/deploy-journal.ts";
import { digestOf, sha256Hex } from "../lib/deploy-plan.ts";
import { readSealArtifact } from "../lib/seal-artifacts.ts";
import {
  type SealJournalEntry,
  deploySealPool,
  sealListings,
  registerTestPositions,
} from "../lib/seal-deployment.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const profiles = resolve(
  root,
  "seal-pool/packages/contracts/deployments/profiles",
);
const { values } = parseArgs({
  options: {
    directory: { type: "string", default: ".local/sepolia-release" },
    broadcast: { type: "boolean", default: false },
    // Deploy on a local Anvil fork of Sepolia (SEAL_SEPOLIA_RPC_URL), which runs no Amsterdam.
    rehearse: { type: "boolean", default: false },
  },
});
const directory = resolve(root, values.directory);
const chainId = 11155111;
const maxFeePerGas = parseUnits("0.1", "gwei");
const priorityFeePerGas = parseUnits("0.005", "gwei");
const profile = JSON.parse(
  await readFile(resolve(profiles, "position-sepolia.json"), "utf8"),
);
const creationPins: Record<
  string,
  { creationSha256: string; gasLimit: number }
> = JSON.parse(
  await readFile(resolve(profiles, "sepolia-create-gas.json"), "utf8"),
);
const key = process.env.SEAL_TESTNET_PRIVATE_KEY;
assert.ok(
  key && /^(?:0x)?[0-9a-f]{64}$/i.test(key),
  "Load SEAL_TESTNET_PRIVATE_KEY from the private deployment environment",
);
const wallet = new Wallet(key.startsWith("0x") ? key : `0x${key}`);
const rpcUrl = process.env.SEAL_SEPOLIA_RPC_URL ?? profile.rpcUrl;
if (values.rehearse)
  assert.ok(isLoopback(rpcUrl), "A rehearsal runs on a local Anvil fork");
else
  assert.equal(new URL(rpcUrl).protocol, "https:", "Use an HTTPS Sepolia RPC");
const rpc = connect(rpcUrl);
/** Forge's build of a Sepolia mock in `test/mocks`, which deploys on test chains only. */
const readMock = async (name: string) =>
  JSON.parse(
    await readFile(
      resolve(
        root,
        `seal-pool/packages/contracts/out/SepoliaAaveV3.sol/${name}.json`,
      ),
      "utf8",
    ),
  ) as { abi: any[]; bytecode: { object: string } };
let lock: Awaited<ReturnType<typeof lockDeploymentRun>> | undefined;
let step = "preflight";
const output = (name: string, value: unknown) =>
  writeFile(resolve(directory, name), JSON.stringify(value, null, 2) + "\n");

try {
  assert.equal(profile.chainId, chainId);
  const target = await detectTarget(rpc, rpcUrl);
  assert.equal(target.chainId, chainId);
  const { amsterdamHeader, block } = await readChainRules(rpc);
  let journalTarget = "sepolia-amsterdam";
  if (values.rehearse) {
    assert.ok(target.kind === "fork", "A rehearsal runs on a local Anvil fork");
    assert.match(target.forkBlockHash, /^0x[0-9a-f]{64}$/i);
    journalTarget = `fork:${target.forkBlock}:${target.forkBlockHash}`;
  } else {
    assert.equal(target.kind, "live", "Use --rehearse on a local fork");
    assert.ok(
      amsterdamHeader,
      "Sepolia must be running Amsterdam for the measured creation limits",
    );
  }
  assert.ok(
    block.baseFee + priorityFeePerGas <= maxFeePerGas,
    "Sepolia fees exceed the deployment fee cap",
  );
  // The pool's wrapped-native token. No Sepolia position holds it: only faucet-mintable tokens
  // are listed, and ETH is idle only, so the deployment never puts ETH or WETH anywhere.
  const weth = profile.weth;
  assert.ok(
    !profile.assets.some(
      (asset) => asset.address.toLowerCase() === weth.toLowerCase(),
    ),
    "List only faucet-mintable tokens on Sepolia, never WETH",
  );
  const listings = sealListings(profile.assets, weth);
  // Aave's own Sepolia reserves are over their supply caps or pay nothing, so the pool lends
  // to a mock market (test/mocks/SepoliaAaveV3.sol) that pays each reserve's `aprBps`.
  const { addressesProvider, faucet } = profile.mockAave;
  const reserves = profile.assets.filter((asset) =>
    asset.modes.includes("aave"),
  );
  step = "preflight Aave mocks";
  for (const address of [addressesProvider, faucet])
    assert.ok((await rpc.getCode(address)) !== "0x", `${address} is missing`);
  const oracle = new Contract(
    await new Contract(
      addressesProvider,
      ["function getPriceOracle() view returns (address)"],
      rpc,
    ).getPriceOracle(),
    ["function getAssetPrice(address) view returns (uint256)"],
    rpc,
  );
  const mintLimit = await new Contract(
    faucet,
    ["function MAX_MINT_AMOUNT() view returns (uint256)"],
    rpc,
  ).MAX_MINT_AMOUNT();
  assert.ok(mintLimit > 0n, "The Aave faucet mints nothing");
  for (const asset of profile.assets) {
    step = `preflight ${asset.symbol}`;
    assert.ok(
      (await rpc.getCode(asset.address)) !== "0x",
      `${asset.symbol} is missing`,
    );
    const token = new Contract(
      asset.address,
      ["function decimals() view returns (uint8)"],
      rpc,
    );
    assert.equal(
      await token.decimals(),
      BigInt(asset.decimals),
      `${asset.symbol} decimals changed`,
    );
    if (asset.modes.includes("aave")) {
      assert.ok(
        Number.isInteger(asset.aprBps) &&
          asset.aprBps > 0 &&
          asset.aprBps <= 10_000,
        `${asset.symbol} needs an aprBps`,
      );
      // The wallet values every asset with Aave's Sepolia oracle.
      assert.ok(
        (await oracle.getAssetPrice(asset.address)) > 0n,
        `Aave's Sepolia oracle has no ${asset.symbol} price`,
      );
    }
  }
  step = "preflight Uniswap V3";
  const { swapRouter, quoter, wrappedNative, mockMarket } = profile.solver;
  const venuePins: Record<string, string> = {};
  for (const address of [swapRouter, quoter]) {
    const code = await rpc.getCode(address);
    assert.ok(code !== "0x", "Missing Uniswap deployment");
    venuePins[address] = keccak256(code);
    const venue = new Contract(
      address,
      ["function WETH9() view returns (address)"],
      rpc,
    );
    assert.equal(
      await venue.WETH9(),
      wrappedNative,
      "Routing WETH differs from Uniswap's WETH9",
    );
  }
  // The solver's seeded mock exchange (`solver.mockMarket`), which stays across pool releases.
  step = "preflight mock exchange";
  for (const address of [
    mockMarket.router,
    mockMarket.quoter,
    ...profile.mockMarketPools,
  ]) {
    const code = await rpc.getCode(address);
    assert.ok(code !== "0x", `Missing mock exchange contract ${address}`);
    venuePins[address] = keccak256(code);
  }
  step = "preflight bytecode";
  for (const [name, pin] of Object.entries(creationPins)) {
    const data =
      name.match(/^(Root(?:Transact16|Transact)P100Data)[0-2]$/)?.[1] ??
      (name.endsWith("Data") ? name : undefined);
    const artifact = await readSealArtifact(
      root,
      name,
      data && `verifiers/generated/${data}.sol`,
    );
    assert.equal(
      sha256Hex(artifact.bytecode.object),
      pin.creationSha256,
      `${name} differs from the Amsterdam rehearsal`,
    );
    assert.ok(
      BigInt(pin.gasLimit) < block.gasLimit / 2n,
      `${name} exceeds half the current block gas limit`,
    );
  }
  const calldataArtifact = await readSealArtifact(root, "RfqCalldata");
  const lender = await readMock("SepoliaAaveV3");
  const interestToken = await readMock("SepoliaAToken");
  // `forge lint` rewrites artifacts without bytecode.
  for (const artifact of [lender, interestToken])
    assert.match(
      artifact.bytecode?.object ?? "",
      /^0x[0-9a-f]{2,}$/i,
      "The Sepolia mocks have no build. Run just build-contracts.",
    );
  // Creations without a pin are estimated, within one transaction's cap each: the RFQ
  // calldata transport, the mock market and its aTokens. The calls: registrations and the
  // reserve listings.
  const gasBudget =
    Object.values(creationPins).reduce(
      (total, pin) => total + BigInt(pin.gasLimit),
      0n,
    ) +
    BigInt(listings.flatMap((asset) => asset.modes).length + reserves.length) *
      500_000n +
    BigInt(2 + reserves.length) * 16_777_216n;
  const maximumWei = gasBudget * maxFeePerGas;
  const balance = await rpc.getBalance(wallet.address);
  assert.ok(
    balance >= maximumWei,
    `The deployer must have at least ${formatEther(maximumWei)} Sepolia ETH`,
  );
  console.log(
    `Sepolia preflight passed at block ${block.number}. Spend cap ${formatEther(maximumWei)} ETH, all of it gas.`,
  );

  if (values.broadcast) {
    lock = await lockDeploymentRun(directory);
    // A previous release used a lock directory. Never delete it or assume its writer stopped.
    assert.ok(
      !(await readdir(directory)).includes("broadcast.lock"),
      "A previous release left broadcast.lock. Check the deployer and journal before resuming.",
    );
    const journal = await DeploymentJournal.open(directory, rpc, {
      chainId,
      deployer: wallet.address,
      target: journalTarget,
      plan: digestOf({
        creationPins,
        listings,
        mockAave: {
          addressesProvider,
          faucet,
          reserves: reserves.map(({ address, aprBps }) => ({
            address,
            aprBps,
          })),
          lender: sha256Hex(lender.bytecode.object),
          interestToken: sha256Hex(interestToken.bytecode.object),
        },
        weth,
        maxFeePerGas,
        priorityFeePerGas,
      }),
    });
    await journal.recheck();

    const submit = async (
      journal: DeploymentJournal,
      name: string,
      kind: "deploy" | "call",
      tx: TransactionRequest,
    ) => {
      step = name;
      const receipt = await journal.submit(
        name,
        kind,
        typeof tx.to === "string" ? tx.to : name,
        {
          async sign() {
            const prior = journal.record.steps.at(-1)?.nonce;
            const nonce =
              prior === undefined
                ? await rpc.getTransactionCount(wallet.address, "latest")
                : prior + 1;
            // A second node behind a load balancer can trail the node that returned the
            // prior receipt. Wait for both views to catch up to the journal's next nonce.
            for (let attempt = 0; ; attempt++) {
              const [latest, pending] = await Promise.all([
                rpc.getTransactionCount(wallet.address, "latest"),
                rpc.getTransactionCount(wallet.address, "pending"),
              ]);
              if (latest === nonce && pending === nonce) break;
              assert.ok(
                latest <= nonce && pending <= nonce && attempt < 20,
                "The deployer nonce disagrees with the journal; wait for pending transactions and inspect the account",
              );
              await sleep(2_000);
            }
            // Estimates from public providers may cap total gas at 50M. The creation
            // limits come from the matched build on Geth under the live state-gas rules.
            const gasLimit = creationPins[name]
              ? BigInt(creationPins[name].gasLimit)
              : ((await retry(() =>
                  rpc.estimateGas({ ...tx, from: wallet.address }),
                )) *
                  125n) /
                100n;
            if (!creationPins[name])
              assert.ok(
                gasLimit <= (kind === "call" ? 500_000n : 16_777_216n),
                `${name} exceeds the deployment budget`,
              );
            const raw = await wallet.signTransaction({
              ...tx,
              nonce,
              chainId,
              gasLimit,
              maxFeePerGas,
              maxPriorityFeePerGas: priorityFeePerGas,
              type: 2,
            });
            return { raw, hash: keccak256(raw), nonce };
          },
          async broadcast(raw) {
            try {
              await retry(() => rpc.broadcastTransaction(raw));
            } catch (error) {
              if (!(await rpc.getTransaction(keccak256(raw)))) throw error;
            }
          },
        },
      );
      if (kind === "deploy") {
        const nonce = journal.find(name)?.nonce;
        assert.ok(nonce !== undefined);
        assert.equal(
          receipt.contractAddress,
          getCreateAddress({ from: wallet.address, nonce }),
        );
      }
      console.log(`${name}: ${receipt.hash} (${receipt.gasUsed} gas)`);
      return receipt;
    };
    // The mock market first: the pool names its Aave pool in its constructor.
    const signer = wallet.connect(rpc);
    const mocks: SealJournalEntry[] = [];
    const mock = async (
      name: string,
      artifact: { abi: any[]; bytecode: { object: string } },
      args: unknown[],
    ) => {
      const factory = new ContractFactory(
        artifact.abi,
        artifact.bytecode.object,
        signer,
      );
      const tx = await factory.getDeployTransaction(...args);
      const receipt = await submit(journal, name, "deploy", tx);
      const address = receipt.contractAddress!;
      const code = await rpc.getCode(address, receipt.blockNumber);
      assert.ok(code !== "0x", `Missing ${name}`);
      mocks.push({
        name,
        address,
        block: receipt.blockNumber,
        hash: receipt.hash,
        gas: receipt.gasUsed.toString(),
        runtimeBytes: (code.length - 2) / 2,
        initcodeBytes: (tx.data!.length - 2) / 2,
        codeHash: keccak256(code),
      });
      return factory.attach(address) as Contract;
    };
    const aave = await mock("SepoliaAaveV3", lender, [
      wallet.address,
      addressesProvider,
      faucet,
    ]);
    const aavePool = await aave.getAddress();
    for (const asset of reserves) {
      const aToken = await mock(
        `SepoliaAToken ${asset.symbol}`,
        interestToken,
        [aavePool, asset.address, asset.symbol],
      );
      await submit(
        journal,
        `Aave reserve ${asset.symbol}`,
        "call",
        await aave.addReserve.populateTransaction(
          asset.address,
          await aToken.getAddress(),
          asset.aprBps,
        ),
      );
    }
    const {
      pool,
      config,
      journal: contracts,
    } = await deploySealPool(
      rpc,
      signer,
      root,
      { poolManager: wallet.address, aavePool, weth },
      (name, kind, tx) => submit(journal, name, kind, tx),
    );
    config.positions = await registerTestPositions(
      pool,
      listings,
      (name, kind, tx) => submit(journal, name, kind, tx),
    );
    contracts.unshift(...mocks);
    // Keep this an add-on to the existing pool. An existing run can deploy the
    // transport without replaying its original addresses or consuming their nonces.
    step = "RFQ calldata transport";
    const rfqJournal = await DeploymentJournal.open(
      resolve(directory, "rfq-calldata"),
      rpc,
      {
        chainId,
        deployer: wallet.address,
        target: journalTarget,
        plan: digestOf({
          rfqAdapter: config.rfqAdapter,
          creation: calldataArtifact.bytecode.object,
        }),
      },
    );
    await rfqJournal.recheck();
    const factory = new ContractFactory(
      calldataArtifact.abi,
      calldataArtifact.bytecode.object,
      wallet.connect(rpc),
    );
    const tx = await factory.getDeployTransaction(config.rfqAdapter);
    const receipt = await submit(rfqJournal, "RfqCalldata", "deploy", tx);
    const rfqCalldata = receipt.contractAddress!;
    const code = await rpc.getCode(rfqCalldata, receipt.blockNumber);
    assert.ok(code !== "0x", "Missing RFQ calldata transport");
    const helper = factory.attach(rfqCalldata) as Contract;
    assert.equal(
      await helper.adapter({ blockTag: receipt.blockNumber }),
      config.rfqAdapter,
    );
    const helperHash = keccak256(code);
    contracts.push({
      name: "RfqCalldata",
      address: rfqCalldata,
      block: receipt.blockNumber,
      hash: receipt.hash,
      gas: receipt.gasUsed.toString(),
      runtimeBytes: (code.length - 2) / 2,
      initcodeBytes: (tx.data!.length - 2) / 2,
      codeHash: helperHash,
    });
    step = "deployment records";
    const checkpoint = await rpc.getBlock(config.deploymentBlock);
    assert.ok(checkpoint?.hash, "No canonical pool deployment block");
    const relay = {
      version: 1,
      chainId,
      pool: config.pool,
      codeHashes: {
        ...config.codeHashes,
        ...venuePins,
        [rfqCalldata]: helperHash,
      },
      rfqCalldata,
      solver: {
        contract: config.routeSolver,
        ...profile.solver,
        via: [
          wrappedNative,
          profile.assets.find((asset) => asset.symbol === "USDC").address,
        ],
      },
    };
    const web = {
      version: 1,
      local: false,
      deploymentId: `sepolia-${config.pool.toLowerCase()}`,
      chainId,
      chainName: "Ethereum Sepolia",
      rpcUrl: profile.rpcUrl,
      rpcFallbacks: [
        "https://sepolia.gateway.tenderly.co",
        "https://ethereum-sepolia.publicnode.com",
      ],
      rpcPolicy: {
        checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
        maxHeadAgeSeconds: 300,
        maxHeadLagBlocks: 8,
        requestTimeoutMs: 8000,
      },
      pool: config.pool,
      aavePool,
      recoveryMode: "local",
      recoveryIndex: "public",
      sealPool: config,
      codeHashes: config.codeHashes,
      relayerUrl: "https://intent.sealpool.app",
      relayerTransport: "private-queue",
      relayerDiscoverKey: true,
    };
    await output("testnet-config.json", web);
    await output("relayer-pins.json", relay);
    await output("deployment-receipts.json", {
      chainId,
      deployer: wallet.address,
      pool: config.pool,
      contracts,
      transactions: [...journal.record.steps, ...rfqJournal.record.steps].map(
        ({ step, address, block, blockHash, hash, gasUsed }) => ({
          step,
          address,
          block,
          blockHash,
          hash,
          gasUsed,
        }),
      ),
    });
    await journal.complete();
    await rfqJournal.complete();
    console.log(`Sepolia pool ${config.pool}`);
  }
} catch (error) {
  // RPC errors can carry credential-bearing URLs, or signed transaction bytes.
  if (error instanceof assert.AssertionError)
    console.error(`${step}: ${error.message}`);
  else
    console.error(
      `Sepolia deployment stopped at ${step} (${error instanceof Error ? error.name : "error"}, ${(error as { code?: string })?.code ?? "no code"}). Inspect the local journal and RPC before resuming.`,
    );
  process.exitCode = 1;
} finally {
  rpc.destroy();
  await lock?.close();
}
