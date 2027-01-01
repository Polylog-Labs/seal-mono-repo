/** Local-only end-to-end exercise of the UI quote, funding, position discovery
 * and exit code, against real Aave, Uniswap and (on Ethereum) Lido. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Contract,
  JsonRpcProvider,
  ZeroAddress,
  keccak256,
  parseEther,
  Signature,
  Wallet,
} from "ethers";
import {
  PositionWallet,
  ROOT_LABELS,
  createRootPhrase,
  memoryMemoStore,
  nodeProve,
  positionId,
  rootKey,
  rootSeed,
  type StarkHelpers,
} from "@seal-pool/sdk";
import {
  marginNetworks,
  marginPair,
} from "../../../apps/shared/margin-markets.ts";
import {
  closingRate,
  executeWalletMargin,
  readMarket,
  readPositions,
} from "../../../apps/web/src/margin/chain.ts";
import type { OpeningHistory } from "../../../apps/web/src/margin/openings.ts";
import { netFundingUsd } from "../../../apps/web/src/margin/funding-history.ts";
import { positionValue } from "../../../apps/web/src/margin/valuation.ts";
import {
  checkSponsor,
  estimateOpening,
  marginSponsor,
  MARGIN_SPONSOR,
  signGasPayment,
  sponsoredCost,
} from "../../../apps/web/src/margin/sponsorship.ts";
import {
  openProblem,
  quoteAdjustment,
  quoteClose,
  quoteOpen,
} from "../../../apps/web/src/margin/quotes.ts";
import { resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { freePort } from "../../lib/local-postgres.ts";
import {
  marginPlan,
  readMarginArtifacts,
} from "../../lib/margin-deployment.ts";
import { startLocalIntentService } from "../../dev/local-intent-service.ts";
import {
  ethereumRelayOracles,
  baseRelayOracles,
} from "../../lib/ethereum-relay-oracles.ts";
import { productionProfile } from "../../lib/production-profile.ts";
import {
  deployLocalSealPool,
  sealListings,
} from "../../lib/seal-deployment.ts";

const name = process.argv[2];
assert.ok(name === "ethereum" || name === "base");
const root = process.cwd();
const target = productionProfile(name);
const network = marginNetworks[target.chainId];
const chainId = 31337n;
const directory = resolve(root, ".local/margin-forks", name);
const source = new JsonRpcProvider(target.endpoint, target.chainId, {
  staticNetwork: true,
});
const forkBlock = process.env.MARGIN_FORK_BLOCK
  ? Number(process.env.MARGIN_FORK_BLOCK)
  : (await source.getBlockNumber()) - 3;
source.destroy();
assert.ok(
  Number.isSafeInteger(forkBlock) && forkBlock >= target.profile.forkBlock,
);
await mkdir(directory, { recursive: true, mode: 0o700 });
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: target.endpoint,
  forkBlock,
  hardfork: "osaka",
  chainId: Number(chainId),
  port: await freePort(),
  extraArgs: ["--silent", "--mnemonic-random", "12"],
  env: { PATH: process.env.PATH, HOME: directory },
});
const rpc = new JsonRpcProvider(anvil.url, chainId, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 100;
let service: Awaited<ReturnType<typeof startLocalIntentService>> | undefined;
const serviceDir = await mkdtemp(join(directory, "relayer-"));
try {
  const deployer = await rpc.getSigner(0);
  const signer = await rpc.getSigner(1);
  const owner = signer.address;
  console.log(name, "block", forkBlock, "deploying on loopback");
  const { config, contracts } = await deployLocalSealPool(rpc, root, {
    listings: sealListings(
      target.profile.assets
        .filter((a) => ["WETH", "wstETH", "USDC", "EURC"].includes(a.symbol))
        .map((a) => ({ ...a, modes: ["idle", "aave"] })),
      network.WETH,
    ),
    aavePool: network.aave,
    weth: network.WETH,
  });
  const pool = contracts.pool;
  const plan = marginPlan(
    await readMarginArtifacts(root),
    target,
    pool,
    deployer.address,
    await deployer.getNonce(),
    Number(chainId),
  );
  const { config: deployment } = await plan.deploy(
    async (role, _kind, request) => {
      const receipt = await (await deployer.sendTransaction(request)).wait();
      assert.equal(receipt?.status, 1, role);
      return receipt!;
    },
  );
  for (const [address, hash] of plan.runtimes)
    assert.equal(keccak256(await rpc.getCode(address)), hash, address);
  console.log("Verified", plan.runtimes.size, "margin contracts");
  for (const route of ["wallet", "seal"] as const)
    assert.equal(
      await closingRate(rpc, deployment, route, await rpc.getBlockNumber()),
      2n,
    );
  // The real service and its database run exclusively on loopback. Use
  // the fork's price feeds and a fresh, locally funded executor.
  await rpc.send("anvil_mine", ["0x20", "0x1"]);
  const feeds =
    name === "ethereum" ? ethereumRelayOracles() : baseRelayOracles();
  service = await startLocalIntentService(
    {
      local: true,
      chainId: Number(chainId),
      rpcUrl: anvil.url,
      sealPool: { ...config, marginAdapters: [deployment] },
      codeHashes: config.codeHashes,
    },
    {
      directory: serviceDir,
      fork: {
        executorKey: Wallet.createRandom().privateKey,
        executorWei: parseEther("10"),
        env: { SEAL_MEASURED_GAS: "off" },
        configure(runtime) {
          runtime.nativeUsd = feeds.nativeUsd;
          runtime.overrides.maxFeePerGasWei = "100000000000";
          for (const [token, asset] of Object.entries<any>(runtime.assets)) {
            const oracle = feeds.assets[asset.underlying.toLowerCase()];
            if (!oracle) {
              delete runtime.assets[token];
              continue;
            }
            asset.usd = oracle.usd;
          }
        },
      },
    },
  );
  const relayConfig = {
    pool,
    chainId: Number(chainId),
    relayerUrl: service.url,
    relayerSubmissionKey: service.runtime.submissionKey,
  };
  console.log("Local intent service ready");
  const pkg = join(root, "releases/prover/seal-wasm/pkg/");
  const prover = (await import(
    pathToFileURL(join(pkg, "seal_wasm.js")).href
  )) as StarkHelpers &
    Parameters<typeof nodeProve>[0] & {
      initSync(o: { module: Uint8Array }): unknown;
    };
  prover.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });
  const words = createRootPhrase();
  const seed = rootSeed(words);
  const key = rootKey(seed, ROOT_LABELS.margin);
  seed.fill(0);
  const restore = (old = false) =>
    new PositionWallet({
      chainId,
      pool,
      deploymentBlock: config.deploymentBlock,
      positions: config.positions,
      adapters: old
        ? { previousMargins: [deployment.poolAdapter] }
        : { margin: deployment.poolAdapter, marginSponsor: deployment.sponsor },
      rpc,
      words,
      helpers: prover,
      prove: nodeProve(prover),
      memos: memoryMemoStore(),
      save: async () => {},
    });
  const btc = name === "base" ? "cbBTC" : "WBTC";
  const eurc =
    name === "base"
      ? "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42"
      : "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c";
  const reserves = [
    eurc,
    network.WETH,
    network.USDC,
    network.wstETH,
    name === "base"
      ? "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"
      : "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
  ];
  const market = async () =>
    readMarket(rpc, network, await rpc.getBlockNumber(), reserves);
  const weth = new Contract(
    network.WETH,
    [
      "function deposit() payable",
      "function approve(address,uint256) returns(bool)",
    ],
    signer,
  );
  await (await weth.deposit({ value: parseEther("5") })).wait();
  const router = new Contract(
    name === "base"
      ? "0x2626664c2603336E57B271c5C0b26F421741e481"
      : "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    [
      "function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns(uint256)",
    ],
    signer,
  );
  const routerAddress = await router.getAddress();
  await (await weth.approve(routerAddress, parseEther("3"))).wait();
  await (
    await router.exactInputSingle([
      network.WETH,
      network.USDC,
      500,
      owner,
      parseEther("1"),
      500_000000n,
      0,
    ])
  ).wait();
  const usdc = new Contract(
    network.USDC,
    [
      "function balanceOf(address) view returns(uint256)",
      "function approve(address,uint256) returns(bool)",
    ],
    signer,
  );
  await (await usdc.approve(routerAddress, 400_000000n)).wait();
  await (
    await router.exactInputSingle([
      network.USDC,
      eurc,
      500,
      owner,
      400_000000n,
      200_000000n,
      0,
    ])
  ).wait();
  if (name === "base") {
    // The bridged token is bought, never minted from ETH on Base.
    await (
      await router.exactInputSingle([
        network.WETH,
        network.wstETH,
        100,
        owner,
        parseEther("2"),
        parseEther("0.5"),
        0,
      ])
    ).wait();
  }
  await checkSponsor(rpc, network, deployment);
  const executor = await rpc.getSigner(2);
  const sponsor = {
    address: deployment.sponsor,
    async prepare(call: { to: string; data: string }) {
      const { request, deadline } = await estimateOpening(
        rpc,
        deployment,
        owner,
        call,
      );
      const fee = sponsoredCost(1_000000n);
      const authorization = await signGasPayment(
        rpc,
        signer,
        network,
        deployment,
        request,
        executor.address,
        fee,
        deadline,
      );
      const { r, s, v } = Signature.from(authorization);
      const charge = new Contract(deployment.sponsor, MARGIN_SPONSOR, executor);
      const params = [call.data, owner, fee, v, r, s] as const;
      const balance = await usdc.balanceOf(executor.address);
      await assert.rejects(
        charge.open.staticCall(call.data, owner, fee + 1n, v, r, s),
      );
      await assert.rejects(
        charge
          .connect(deployer)
          .getFunction("open")
          .staticCall(...params),
      );
      const gas = await charge.open.estimateGas(...params);
      assert.ok(BigInt(request.gas) >= gas);
      return async () => {
        const tx = await charge.open(...params, {
          gasLimit: (gas * 12n) / 10n,
        });
        const receipt = await tx.wait();
        console.log(
          "USDC sponsored gas",
          String(request.gas),
          String(gas),
          String(receipt.gasUsed),
        );
        assert.equal(receipt.status, 1);
        assert.equal(await usdc.balanceOf(executor.address), balance + fee);
        await assert.rejects(charge.open.staticCall(...params));
        return { transactionHash: receipt.hash };
      };
    },
  };
  console.log(
    "Short eligibility",
    openProblem(await market(), "short") ?? "available",
  );
  // Keep the same public history across opens and closes, as the live desk does.
  const history: OpeningHistory = new Map();
  for (const trade of ["long", "short", "loop", "eurc"] as const) {
    const fx = trade === "eurc";
    const side = trade === "eurc" ? "long" : trade;
    const amount = fx ? 50_000000n : parseEther("0.1");
    const pair = marginPair(
      network,
      side,
      fx
        ? { base: "EURC", quote: "USDC" }
        : side === "short"
          ? { base: btc, quote: "WETH" }
          : undefined,
    );
    for (const funding of ["wallet", "seal"] as const) {
      const listed = !fx || name === "ethereum";
      if (!listed && funding === "seal") continue;
      console.log("Opening", trade, funding);
      const wallet = restore();
      const snapshot = await market();
      snapshot.instrument = { base: pair.base, quote: pair.quote };
      const source = positionId(
        pair.input === "WETH"
          ? ZeroAddress
          : snapshot.reserves[pair.input].address,
        "idle",
      );
      if (funding === "seal")
        await wallet.deposit(signer, source, amount, amount);
      const open = await quoteOpen(
        snapshot,
        side,
        amount,
        side === "loop" ? 550 : 150,
      );
      if (side === "loop" || fx) assert.ok(open.order.eModeCategory);
      console.log(
        "eMode",
        open.order.eModeCategory,
        "health minimum",
        String(open.order.minHealthFactor),
      );
      const executor = service.runtime.executor;
      const chargedBefore = await usdc.balanceOf(executor);
      let quoted = 0n;
      const relay =
        trade === "short"
          ? undefined
          : trade === "long"
            ? sponsor
            : await marginSponsor(
                relayConfig,
                rpc,
                snapshot,
                deployment,
                owner,
                async () => signer,
                async (cost) => {
                  assert.ok(cost.networkUsdc > 0n);
                  assert.equal(
                    cost.fee,
                    (cost.networkUsdc * 110n + 99n) / 100n,
                  );
                  quoted = cost.fee;
                  return true;
                },
              );
      if (trade === "long" && funding === "seal") {
        const before = wallet.inFlight();
        await assert.rejects(
          wallet.fundMargin(signer, source, amount, open.order, {
            address: deployment.sponsor,
            async prepare() {
              throw new Error("User cancelled");
            },
          }),
          /User cancelled/,
        );
        assert.deepEqual(wallet.inFlight(), before);
      }
      const result =
        funding === "wallet"
          ? await executeWalletMargin(
              rpc,
              async () => signer,
              owner,
              network,
              pool,
              deployment,
              open.order,
              relay,
            )
          : await wallet.fundMargin(signer, source, amount, open.order, relay);
      if (fx || trade === "loop") {
        assert.ok(quoted > 0n);
        assert.equal(await usdc.balanceOf(executor), chargedBefore + quoted);
        console.log("Confirmed relayer USDC payment in micro-USDC", quoted);
      }
      const after = await market();
      const inspect = async () =>
        readPositions(
          rpc,
          chainId,
          pool,
          after,
          { ...deployment, open: false },
          funding === "seal" ? { key } : { wallet: owner },
          await rpc.getBlockNumber(),
          undefined,
          history,
        );
      const positions = await inspect();
      assert.equal(positions.length, 1);
      let [position] = positions;
      assert.equal(position.account, result.account);
      assert.equal(position.side, side);
      const aave = new Contract(
        network.aave,
        ["function getUserEMode(address) view returns(uint256)"],
        rpc,
      );
      assert.equal(
        await aave.getUserEMode(position.account),
        BigInt(open.order.eModeCategory ?? 0),
      );
      assert.ok(position.health >= open.order.minHealthFactor);
      assert.ok(position.debt > 0n && position.debt <= open.order.maxDebt);
      const readFunding = async () => {
        const net = await netFundingUsd(
          rpc,
          chainId,
          after,
          position,
          await rpc.getBlockNumber(),
          history,
        );
        assert.ok(net !== undefined && net > 0n);
        const value = positionValue(after, { ...position, netFundingUsd: net });
        assert.equal(value.pnl, value.equity - net);
        return net;
      };
      let net = await readFunding();
      if (trade === "long") {
        for (const kind of ["add", "repay", "increase", "reduce"] as const) {
          const previous = position;
          const amount =
            kind === "repay"
              ? 5_000000n
              : kind === "reduce"
                ? position.debt / 3n
                : parseEther("0.01");
          const editor = restore();
          const input =
            kind === "repay" ? positionId(network.USDC, "idle") : source;
          if (funding === "seal" && kind !== "reduce")
            await editor.deposit(signer, input, amount, amount);
          const { order } = await quoteAdjustment(
            await market(),
            position,
            kind,
            amount,
            await closingRate(
              rpc,
              deployment,
              funding,
              await rpc.getBlockNumber(),
            ),
            200,
          );
          if (funding === "wallet")
            await executeWalletMargin(
              rpc,
              async () => signer,
              owner,
              network,
              pool,
              deployment,
              order,
            );
          else if ("margin" in order)
            await editor.fundMargin(signer, input, amount, order);
          else
            await editor.closeMargin(
              signer,
              deployment.poolAdapter,
              order,
              order.collateral,
            );
          const updated = await inspect();
          assert.equal(updated.length, 1);
          [position] = updated;
          assert.equal(position.account, previous.account);
          assert.equal(position.nonce, previous.nonce + 1n);
          assert.equal(position.eModeCategory, previous.eModeCategory);
          const previousNet = net;
          net = await readFunding();
          assert.ok(kind === "reduce" ? net < previousNet : net > previousNet);
          if (kind === "repay" || kind === "reduce")
            assert.ok(position.debt < previous.debt);
          if (kind === "add" || kind === "increase")
            assert.ok(position.collateral > previous.collateral);
          if (kind === "increase") assert.ok(position.health < previous.health);
          else assert.ok(position.health > previous.health);
          console.log("Adjusted", funding, kind, position.nonce);
        }
      }
      const close = await quoteClose(
        await market(),
        position,
        await closingRate(rpc, deployment, funding, await rpc.getBlockNumber()),
      );
      const restored = restore(true);
      const token = snapshot.reserves[pair.collateral].address;
      const output = positionId(token, "idle");
      const adapter = new Contract(
        funding === "seal" ? deployment.poolAdapter : deployment.walletAdapter,
        ["function protocolFees(address) view returns(uint256)"],
        rpc,
      );
      const feesBefore: bigint = await adapter.protocolFees(token);
      const before =
        (await restored.balances()).find((b) => b.position.id === output)
          ?.shares ?? 0n;
      if (funding === "seal") {
        await restored.closeMargin(
          signer,
          deployment.poolAdapter,
          close,
          token,
        );
      } else {
        const { proceeds } = await executeWalletMargin(
          rpc,
          async () => signer,
          owner,
          network,
          pool,
          { ...deployment, open: false },
          close,
        );
        assert.ok(proceeds >= close.minAssetsOut);
        if (listed) await restored.deposit(signer, output, proceeds, proceeds);
        else console.log("Closed to wallet", proceeds, pair.collateral);
      }
      const charged: bigint = (await adapter.protocolFees(token)) - feesBefore;
      assert.ok(charged > 0n && charged <= close.maxProtocolFee);
      assert.equal((await inspect()).length, 0);
      const recovered = restore(true);
      const shares =
        (await recovered.balances()).find((b) => b.position.id === output)
          ?.shares ?? 0n;
      if (listed) assert.ok(shares >= before + close.minAssetsOut);
      if (listed)
        console.log(
          "Closed and recovered",
          side,
          funding,
          shares - before,
          pair.collateral,
        );
    }
  }
  key.fill(0);
} finally {
  await service?.stop();
  rpc.destroy();
  await anvil.stop();
  if (service) await rm(serviceDir, { recursive: true, force: true });
}
