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
  readAtOrAfter,
  retry,
  sleep,
} from "../lib/deploy-chain.ts";
import {
  checkSavedDeployment,
  DeploymentJournal,
  lockDeploymentRun,
} from "../lib/deploy-journal.ts";
import { sepoliaDeployer } from "../lib/sepolia-deployer.ts";
import { digestOf, sha256Hex } from "../lib/deploy-plan.ts";
import { ethereumLaunchPositions } from "../lib/ethereum-listings.ts";
import { readSealArtifact } from "../lib/seal-artifacts.ts";
import {
  type SealJournalEntry,
  type SealListing,
  deploySealPool,
  sealListings,
  sealPositions,
  registerTestPositions,
} from "../lib/seal-deployment.ts";
import publicNetwork from "../../config/sepolia/testnet-config.json" with { type: "json" };
import profile from "../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json" with { type: "json" };

const root = fileURLToPath(new URL("../../", import.meta.url));
const profiles = resolve(
  root,
  "seal-pool/packages/contracts/deployments/profiles",
);
const { values } = parseArgs({
  options: {
    directory: { type: "string" },
    broadcast: { type: "boolean", default: false },
    "public-preflight": { type: "boolean", default: false },
    // Deploy on a local Anvil fork of Sepolia (SEAL_SEPOLIA_RPC_URL), which runs no Amsterdam.
    rehearse: { type: "boolean", default: false },
  },
});
const directory = resolve(root, values.directory ?? ".local/sepolia-release");
const chainId = 11155111;
const maxFeePerGas = parseUnits("0.1", "gwei");
const priorityFeePerGas = parseUnits("0.005", "gwei");
const creationPins: Record<
  string,
  { creationSha256: string; gasLimit: number }
> = JSON.parse(
  await readFile(resolve(profiles, "sepolia-create-gas.json"), "utf8"),
);
const { address: deployer, wallet } = sepoliaDeployer(
  {
    publicPreflight: values["public-preflight"],
    broadcast: values.broadcast,
    rehearse: values.rehearse,
  },
  () => process.env.SEAL_TESTNET_PRIVATE_KEY,
);
// Keep operator endpoints out of the public wallet record. Carry forward
// only the published RPC order when creating the new pool's configuration.
const publicRpc = publicNetwork.rpcUrl;
const rpcUrl = process.env.SEAL_SEPOLIA_RPC_URL ?? publicRpc;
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
  assert.equal(publicNetwork.chainId, chainId);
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
  const weth = profile.weth;
  assert.equal(weth, profile.solver.wrappedNative, "Match the routing wrapper");
  const listings = sealListings(profile.assets as SealListing[], weth);
  const shape = ({
    symbol,
    decimals,
    mode,
  }: ReturnType<typeof sealPositions>[number]) => ({ symbol, decimals, mode });
  assert.deepEqual(
    sealPositions(listings).map(shape),
    ethereumLaunchPositions().map(shape),
    "Sepolia must mirror the Ethereum launch positions",
  );
  const wrapper = profile.assets.find((a) => a.address === weth);
  assert.ok(wrapper?.interestBuffer, "Missing WETH interest budget");
  const wrapWei =
    parseUnits(wrapper.mint, 18) + parseUnits(wrapper.interestBuffer, 18);
  assert.equal(wrapWei, parseUnits("0.006", 18), "Unexpected test ETH funding");
  // Aave's own Sepolia reserves are over their supply caps or pay nothing, so the pool lends
  // to a mock market (test/mocks/SepoliaAaveV3.sol) that pays each reserve's `aprBps`.
  const { addressesProvider, faucet, priceWeth, testOracle } = profile.mockAave;
  const reserves = profile.assets.filter((asset) =>
    asset.modes.includes("aave"),
  );
  step = "preflight Aave mocks";
  for (const address of [addressesProvider, faucet, testOracle])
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
        asset.aprBps !== undefined &&
          Number.isInteger(asset.aprBps) &&
          asset.aprBps > 0 &&
          asset.aprBps <= 10_000,
        `${asset.symbol} needs an aprBps`,
      );
    }
    const priceSource = asset.testOracle
      ? new Contract(testOracle, oracle.interface, rpc)
      : oracle;
    assert.ok(
      (await priceSource.getAssetPrice(
        asset.address === weth ? priceWeth : asset.address,
      )) > 0n,
      `Missing Sepolia price for ${asset.symbol}`,
    );
  }
  step = "preflight Uniswap V3";
  const { swapRouter, quoter, wrappedNative, mockMarket } = profile.solver;
  assert.equal(
    mockMarket.hub,
    profile.assets.find((asset) => asset.symbol === "USDC")?.address,
  );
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
  const market = new Contract(
    mockMarket.quoter,
    ["function getPool(address,address,uint24) view returns(address)"],
    rpc,
  );
  const spokes = mockMarket.assets.filter((token) => token !== mockMarket.hub);
  assert.equal(spokes.length, profile.mockMarketPools.length);
  for (const [index, token] of spokes.entries()) {
    const address = await market.getPool(
      mockMarket.hub,
      token,
      mockMarket.poolFee,
    );
    assert.equal(address, profile.mockMarketPools[index]);
    const pool = new Contract(
      address,
      [
        "function reserve0() view returns(uint112)",
        "function reserve1() view returns(uint112)",
      ],
      rpc,
    );
    assert.ok(
      (await pool.reserve0()) > 0n && (await pool.reserve1()) > 0n,
      "Empty test market",
    );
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
  // calldata transport, the mock market and its aTokens. Calls cover registrations,
  // reserve listings, test balances and interest buffers.
  const calls =
    listings.flatMap((asset) => asset.modes).length +
    reserves.length +
    profile.assets.length +
    reserves.filter((a) => a.interestBuffer).length;
  const unpinnedCreations = 2 + reserves.length;
  const total = Object.keys(creationPins).length + unpinnedCreations + calls;
  const gasBudget =
    Object.values(creationPins).reduce(
      (total, pin) => total + BigInt(pin.gasLimit),
      0n,
    ) +
    BigInt(calls) * 500_000n +
    BigInt(unpinnedCreations) * 16_777_216n;
  const maximumWei = gasBudget * maxFeePerGas + wrapWei;
  const balance = await rpc.getBalance(deployer);
  assert.ok(
    balance >= maximumWei,
    `The deployer must have at least ${formatEther(maximumWei)} Sepolia ETH`,
  );
  console.log(
    `Sepolia preflight passed at block ${block.number}. Spend cap ${formatEther(maximumWei)} ETH including ${formatEther(wrapWei)} ETH to wrap.`,
  );

  if (values["public-preflight"])
    console.log(
      `Public checks only. Deployer ${deployer} has ${formatEther(balance)} Sepolia ETH. No signing key checked.`,
    );

  if (values.broadcast) {
    assert.ok(wallet, "A broadcast requires the deployment signer");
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
        funding: profile.assets,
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

    // Both journals replay each confirmed receipt once, including on a restart.
    let completed = 0;
    let fees = 0n;
    let wrapped = 0n;
    const spend = () =>
      `Spent ${formatEther(fees + wrapped)} of ${formatEther(maximumWei)} Sepolia ETH (${formatEther(fees)} fees, ${formatEther(wrapped)} wrapped).`;
    const submit = async (
      journal: DeploymentJournal,
      name: string,
      kind: "deploy" | "call",
      tx: TransactionRequest,
    ) => {
      step = name;
      const saved = journal.find(name);
      const confirmed = saved?.status === "confirmed";
      const progress = `[${completed + 1}/${total}]`;
      if (!confirmed)
        console.log(`${progress} ${saved ? "Resuming" : "Preparing"} ${name}`);
      if (saved)
        checkSavedDeployment(
          saved,
          tx,
          wallet.address,
          BigInt(chainId),
          maxFeePerGas,
        );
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
            console.log(`${progress} Submitted ${name} ${keccak256(raw)}`);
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
      completed++;
      fees += receipt.gasUsed * receipt.gasPrice;
      wrapped += BigInt(tx.value ?? 0);
      const address = receipt.contractAddress
        ? " at " + receipt.contractAddress
        : "";
      console.log(
        `${progress} ${confirmed ? "Rechecked" : "Confirmed"} ${name}${address} in block ${receipt.blockNumber}. ${spend()}\n  ${receipt.hash} (${receipt.gasUsed} gas)`,
      );
      // Give the other public RPC nodes time to see this block before estimating
      // or submitting a dependent transaction. Replays already have that state.
      if (!values.rehearse && !confirmed) await sleep(3_000);
      return receipt;
    };
    // Supply a test balance of every listed asset. Only WETH needs native Sepolia ETH.
    const fund = async (
      asset: (typeof profile.assets)[number],
      recipient: string,
      amount: bigint,
      name: string,
    ) => {
      const token = new Contract(
        asset.address,
        [
          "function mint(address,uint256)",
          "function deposit() payable",
          "function transfer(address,uint256) returns(bool)",
        ],
        rpc,
      );
      const tap = new Contract(
        faucet,
        ["function mint(address,address,uint256)"],
        rpc,
      );
      let tx: TransactionRequest;
      if (asset.address === weth) {
        tx =
          recipient === wallet.address
            ? await token.deposit.populateTransaction({ value: wrapWei })
            : await token.transfer.populateTransaction(recipient, amount);
      } else if (asset.testOracle) {
        tx = await token.mint.populateTransaction(recipient, amount);
      } else {
        assert.ok(amount <= mintLimit * 10n ** BigInt(asset.decimals));
        tx = await tap.mint.populateTransaction(
          asset.address,
          recipient,
          amount,
        );
      }
      await submit(journal, name, "call", tx);
    };
    for (const asset of profile.assets) {
      await fund(
        asset,
        wallet.address,
        parseUnits(asset.mint, asset.decimals),
        `Mint ${asset.symbol}`,
      );
    }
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
      const code = await readAtOrAfter(
        rpc,
        receipt.blockNumber,
        () => rpc.getCode(address),
        (code) => code !== "0x",
        name,
      );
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
      if (asset.interestBuffer) {
        await fund(
          asset,
          await aToken.getAddress(),
          parseUnits(asset.interestBuffer, asset.decimals),
          `Fund ${asset.symbol} interest`,
        );
      }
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
    const code = await readAtOrAfter(
      rpc,
      receipt.blockNumber,
      () => rpc.getCode(rfqCalldata),
      (code) => code !== "0x",
      "RfqCalldata",
    );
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
        via: [wrappedNative, mockMarket.hub],
      },
    };
    const web = {
      version: 1,
      local: false,
      deploymentId: `sepolia-${config.pool.toLowerCase()}`,
      chainId,
      chainName: "Ethereum Sepolia",
      rpcUrl: publicRpc,
      rpcFallbacks: publicNetwork.rpcFallbacks,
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
    console.log(
      `Sepolia deployment complete. ${completed}/${total} transactions. ${spend()}`,
    );
    for (const { name, address } of contracts)
      console.log(`  ${name}  ${address}`);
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
