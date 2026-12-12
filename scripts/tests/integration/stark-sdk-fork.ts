/**
 * `just test-stark-sdk`: the SDK's `@seal-pool/sdk/stark` `PositionWallet` against the hash-based
 * SealPool on a local Anvil fork of Ethereum mainnet, with real proofs from the pinned Node prover
 * (`releases/prover/seal-wasm/pkg`, what `@seal-pool/prover/node` instantiates).
 *
 * Two accounts of 24 words, Alice and Bob, each with a funded Anvil key, run straight against the
 * pool and its adapters (no relayer):
 * With `--rehearsal RUN`, restore the activated deployment on this suite's own development
 * fork. First check a deposit and self-paid exit for each launch position.
 *  1. Alice deposits ETH and USDC into their listed positions.
 *  2. Alice pays Bob ETH as a pending payment; Bob's memo scan recovers its opening, he imports the
 *     payment file, claims it and withdraws part of it to a separate recipient.
 *  3. The same with USDC from Alice's Aave position.
 *  4. Bob asks for a direct payment; Alice pays his precommitment with a memo, and Bob finds the
 *     note through the memo store alone.
 *  5. Alice pays Bob ETH from Aave, which Bob never claims: her reclaim is refused before seven
 *     days, then succeeds after time travel.
 *  6. Alice makes four USDC notes and withdraws more than two hold. The wallet consolidates
 *     first.
 *  7. Alice converts idle USDC (ETH on the launch profile) to Aave through ConvertAdapter.
 *  8. Recovery: a new wallet of Alice's words with no saved state and a new pool history rebuilds
 *     the same balances.
 *  9. Alice pays a payment link; Bob claims it from its file.
 * 10. Alice proves and places an intent, which IntentAdapter.validate accepts, and its note stays
 *     reserved; the sponsored-deposit digest and a deposit address equal the contracts' own.
 * 11. Relayed, by an in-process relayer that follows the wire contract (#558,
 *     scripts/tests/fixtures/relayer-wire/hash-based): it quotes, opens each sealed frame with its
 *     submission key and sends the actions from its own key. Alice pays Bob through it (fee note),
 *     Bob withdraws through it (public fee) with no signer of his own, and Alice consolidates
 *     through it (the fee transact and the consolidation in one 192 KiB frame).
 * It prints each proof's Node proving time.
 *
 * TODO(#544 WP11): the same relayed flows against the relayer service itself (intent-service-rs),
 * once it serves the hash-based routes (`/relay/quote`, `/relay/submit`,
 * `/memos/*`), with the SDK's `relayClient`.
 *
 * Upstream RPC: `ETHEREUM_MAINNET_RPC`, else the Ethereum profile's `publicRpc`.
 */
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { rehearsalFork, rehearsalPool } from "../../lib/rehearsal-fork.ts";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  ZeroHash,
  hexlify,
  parseEther,
  randomBytes,
  parseUnits,
  toQuantity,
  type Signer,
} from "ethers";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { XWingKey } from "@seal-pool/sdk";
import {
  DEPOSIT_ADAPTER_ABI,
  SEAL_POOL_ABI,
  fromBase64,
  memoHash,
  pvDigest,
  relayAad,
  relayEnqueue,
  relaySizeClass,
  unframeRelaySubmission,
  type PositionActionRelay,
  type RelayOperation,
  type RelayQuote,
  DEPOSIT_ADDRESS_FACTORY_ABI,
  INTENT_ADAPTER_ABI,
  PositionWallet,
  RefundNotReadyError,
  depositDigest,
  depositRequestTuple,
  depositTermsTuple,
  deriveDepositAddress,
  intentTuple,
  wordKeys,
  type DepositRequest,
  memoryMemoStore,
  nodeProve,
  positionId,
  type PositionWalletState,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { redactUrl, resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { fundLocalToken } from "../../lib/local-funding.ts";
import { freePort } from "../../lib/local-postgres.ts";
import {
  FORK_ASSETS,
  FORK_CHAIN_ID,
  MAINNET,
  aaveReserve,
  devKey,
} from "../../lib/position-fork.ts";
import {
  deployLocalSealPool,
  sealListings,
} from "../../lib/seal-deployment.ts";

const root = process.cwd();
const directory = resolve(root, ".local/stark-sdk-fork");
// seal-core's SDK vector accounts (crates/seal-core/testdata/sdk-vectors.json): public test words.
const ALICE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const BOB =
  "absurd document sheriff demise dress october topic angry exact priority boat stay bleak divert boss raw option best history hunt unable toy exhaust face";
const USDC = FORK_ASSETS.find((a) => a.symbol === "USDC")!.address;
const ERC20 = ["function balanceOf(address) view returns (uint256)"];

type Prover = StarkHelpers & {
  proveTransact(witness: string): unknown;
  proveBatch(witness: string): unknown;
  proveConsolidate(witness: string): unknown;
};
async function loadProver(): Promise<Prover> {
  const pkg = join(root, "releases/prover/seal-wasm/pkg/");
  const wasm = await import(pathToFileURL(join(pkg, "seal_wasm.js")).href);
  wasm.initSync({ module: readFileSync(join(pkg, "seal_wasm_bg.wasm")) });
  return wasm as Prover;
}

const profile = JSON.parse(
  await readFile(
    "seal-pool/packages/contracts/deployments/profiles/ethereum.json",
    "utf8",
  ),
);
const { values } = parseArgs({ options: { rehearsal: { type: "string" } } });
const rehearsal =
  values.rehearsal === undefined
    ? undefined
    : await rehearsalFork(resolve(values.rehearsal));
const upstream = process.env.ETHEREUM_MAINNET_RPC ?? profile.publicRpc;
const source = new JsonRpcProvider(upstream, 1, {
  staticNetwork: true,
  batchMaxCount: 1,
});
const forkBlock =
  rehearsal?.origin.number ??
  (process.env.STARK_SDK_FORK_BLOCK
    ? Number(process.env.STARK_SDK_FORK_BLOCK)
    : (await source.getBlockNumber()) - 2);
assert.ok(Number.isSafeInteger(forkBlock) && forkBlock > 0);
const forkHeader = await source.getBlock(forkBlock);
assert.ok(forkHeader?.hash, "fork block has a hash");
source.destroy();
const home = join(directory, "anvil-home");
await mkdir(home, { recursive: true, mode: 0o700 });
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: upstream,
  forkBlock,
  hardfork: profile.deployment.hardfork,
  chainId: FORK_CHAIN_ID,
  port: await freePort(),
  extraArgs: ["--silent"],
  env: { PATH: process.env.PATH, HOME: home },
});
const rpc = new JsonRpcProvider(anvil.url, FORK_CHAIN_ID, {
  staticNetwork: true,
  cacheTimeout: -1,
});
rpc.pollingInterval = 100;
const times: { step: string; kind: string; ms: number }[] = [];
let step = "";
const say = (text: string) => console.log(`\n== ${(step = text)}`);

try {
  console.log(
    `Anvil ${anvil.version} forked block ${forkBlock} from ${redactUrl(upstream)}`,
  );
  const verified = rehearsal && (await rehearsalPool(rehearsal, rpc));
  // Public test keys carry EIP-7702 delegations on mainnet; here they are plain, funded EOAs.
  const keys = [0, 1, 2].map((i) => new Wallet(devKey(i)).address);
  for (const address of keys) {
    await rpc.send("anvil_setCode", [address, "0x"]);
    await rpc.send("anvil_setBalance", [
      address,
      toQuantity(parseEther("10000")),
    ]);
  }
  async function deployFixture() {
    const assets = await Promise.all(
      FORK_ASSETS.filter((a) => a.symbol === "USDC" || a.symbol === "WETH").map(
        async (asset) => ({
          symbol: asset.symbol,
          address: asset.address,
          decimals: asset.decimals,
          modes: (await aaveReserve(rpc, MAINNET.aavePool, asset.address)).live
            ? (["idle", "aave"] as const)
            : (["idle"] as const),
        }),
      ),
    );
    return deployLocalSealPool(rpc, root, {
      listings: sealListings(assets, MAINNET.weth),
      aavePool: MAINNET.aavePool,
      weth: MAINNET.weth,
    });
  }
  const { contracts, config } = verified ?? (await deployFixture());
  const ids = new Set(config.positions.map((p) => p.id));
  const ETH = positionId(ZeroAddress, "idle");
  const ETH_AAVE = positionId(ZeroAddress, "aave");
  const USDC_IDLE = positionId(USDC, "idle");
  const USDC_AAVE = positionId(USDC, "aave");
  const aave = ids.has(ETH_AAVE) && ids.has(USDC_AAVE);
  // Ethereum lists only Aave USDC. ETH has both modes for the conversion check.
  if (rehearsal)
    assert.ok(aave && ids.has(ETH), "Missing Ethereum launch position");
  const usdcPosition = rehearsal ? USDC_AAVE : USDC_IDLE;
  console.log(
    `Positions: ${config.positions.map((p) => `${p.symbol} ${p.mode}`).join(", ")}`,
  );

  const prover = await loadProver();
  const prove = nodeProve(prover);
  const memos = memoryMemoStore();
  const saved = new Map<string, PositionWalletState>();
  const wallet = (name: string, words: string, state?: PositionWalletState) =>
    new PositionWallet({
      chainId: BigInt(FORK_CHAIN_ID),
      pool: contracts.pool,
      deploymentBlock: config.deploymentBlock,
      positions: config.positions,
      adapters: {
        intent: contracts.intentAdapter,
        rfq: contracts.rfqAdapter,
        convert: contracts.convertAdapter,
        deposit: contracts.depositAdapter,
        depositAddressFactory: contracts.depositAddressFactory,
      },
      rpc,
      words,
      helpers: prover,
      prove,
      memos,
      state,
      save: async (s) => void saved.set(name, s),
      onProof: (kind, proof) => {
        times.push({ step, kind, ms: proof.ms });
        console.log(`   ${kind} proof: ${(proof.ms / 1000).toFixed(1)} s`);
      },
    });
  const alice = wallet("alice", ALICE);
  const bob = wallet("bob", BOB);
  const aliceSigner: Signer = await rpc.getSigner(keys[1]);
  const bobSigner: Signer = await rpc.getSigner(keys[2]);
  const usdc = new Contract(USDC, ERC20, rpc);
  const shares = async (w: PositionWallet, id: string) =>
    (await w.balances()).find((b) => b.position.id === id)?.shares ?? 0n;

  async function verifyLaunchExits(manifestSha256: string) {
    say("Check deposits and direct exits for every launch position");
    const pool = new Contract(contracts.pool, SEAL_POOL_ABI, rpc);
    const recipient = keys[0];
    for (const { id, token, symbol, mode, decimals } of config.positions) {
      const amount = parseUnits("1", decimals);
      const native = token === ZeroAddress;
      if (!native) await fundLocalToken(rpc, anvil.url, token, keys[2], amount);
      const asset = new Contract(token, ERC20, rpc);
      const balance = async (): Promise<bigint> =>
        native ? rpc.getBalance(recipient) : asset.balanceOf(recipient);
      const atStart: bigint = await pool.totalShares(id);
      assert.equal(await shares(bob, id), 0n);
      const expectedShares: bigint = await pool.previewDeposit(
        token,
        mode === "aave" ? 1 : 0,
        amount,
      );
      assert.ok(expectedShares > 0n);
      const deposit = await bob.deposit(bobSigner, id, amount, expectedShares);
      assert.equal(deposit.shares, expectedShares);
      assert.equal(await shares(bob, id), deposit.shares);
      assert.equal(await pool.totalShares(id), atStart + deposit.shares);
      const before = await balance();
      const preview: bigint = await pool.previewRedeem(id, deposit.shares);
      // Each position starts empty. Aave rounds down by at most one base unit
      // here and can accrue interest while the wallet proves its withdrawal.
      assert.ok(preview >= amount - 1n);
      const withdrawn = await bob.withdraw(
        bobSigner,
        id,
        deposit.shares,
        recipient,
        preview,
      );
      assert.equal(withdrawn.consolidations.length, 0);
      assert.ok(withdrawn.transactionHash);
      const tx = await rpc.getTransactionReceipt(withdrawn.transactionHash);
      assert.ok(tx && tx.status === 1);
      assert.equal(tx.from, keys[2]);
      assert.equal(tx.to, contracts.pool);
      const events = tx.logs
        .filter((log) => log.address === contracts.pool)
        .map((log) => pool.interface.parseLog(log));
      const payouts = events.filter((event) => event?.name === "Payout");
      const spends = events.filter((event) => event?.name === "Transact");
      assert.equal(payouts.length, 1);
      assert.equal(spends.length, 1);
      const payout = payouts[0]!.args;
      assert.equal(payout.positionId, BigInt(id));
      assert.equal(payout.recipient, recipient);
      const sent = await rpc.getTransaction(tx.hash);
      assert.ok(sent);
      const direct = pool.interface.parseTransaction(sent);
      assert.ok(direct && direct.name === "transact");
      assert.equal(direct.args.relayer, ZeroAddress);
      assert.equal(direct.args.fee, 0n);
      // For a zero relayer in the signed context, Payout records msg.sender.
      assert.equal(payout.relayer, tx.from);
      assert.equal(payout.fee, 0n);
      assert.equal(payout.shares, deposit.shares);
      const after = await balance();
      assert.ok(payout.assets >= preview);
      if (mode === "idle") assert.equal(payout.assets, amount);
      assert.equal(after - before, payout.assets);
      assert.equal(await shares(bob, id), 0n);
      assert.equal(await pool.totalShares(id), atStart);
      const nullifiers = [spends[0]!.args.nf0, spends[0]!.args.nf1];
      assert.notEqual(nullifiers[0], nullifiers[1]);
      for (const nf of nullifiers) {
        assert.equal(
          await pool.nullifierSpent(nf, { blockTag: tx.blockNumber - 1 }),
          false,
        );
        assert.equal(
          await pool.nullifierSpent(nf, { blockTag: tx.blockNumber }),
          true,
        );
      }
      console.log(
        "POSITION_EXIT " +
          JSON.stringify({
            manifestSha256,
            position: id,
            symbol,
            mode,
            deposit: deposit.transactionHash,
            withdrawal: tx.hash,
            from: tx.from,
            to: tx.to,
            status: tx.status,
            recipient: payout.recipient,
            relayer: direct.args.relayer,
            fee: payout.fee.toString(),
            block: tx.blockNumber,
            blockHash: tx.blockHash,
            depositAssets: amount.toString(),
            shares: deposit.shares.toString(),
            preview: preview.toString(),
            payout: payout.assets.toString(),
            balances: [before.toString(), after.toString()],
            gasUsed: tx.gasUsed.toString(),
            nullifiers,
          }),
      );
    }
  }

  if (rehearsal) await verifyLaunchExits(rehearsal.manifestSha256);

  say("1. deposits: ETH and USDC in listed positions");
  await fundLocalToken(rpc, anvil.url, USDC, keys[1], parseUnits("100000", 6));
  const depositPositions = rehearsal
    ? [ETH, ETH_AAVE, USDC_AAVE]
    : aave
      ? [ETH, ETH_AAVE, USDC_IDLE, USDC_AAVE]
      : [ETH, USDC_IDLE];
  for (const id of depositPositions) {
    const amount =
      id === ETH || id === ETH_AAVE ? parseEther("1") : parseUnits("1000", 6);
    const out = await alice.deposit(aliceSigner, id, amount, 1n);
    assert.ok(out.shares > 0n);
    assert.match(out.hint!, /^0x01/);
    console.log(
      `   ${id.slice(0, 10)}…: ${out.shares} shares at leaf ${out.index}`,
    );
  }
  for (const id of depositPositions)
    assert.ok((await shares(alice, id)) > 0n, `Alice holds ${id}`);

  say("2. pending ETH payment: memo, payment file, claim, withdraw");
  const ethShares = await shares(alice, ETH);
  const pay = ethShares / 4n;
  const sent = await alice.transfer(
    aliceSigner,
    ETH,
    pay,
    bob.paymentAddress(),
  );
  assert.equal(sent.consolidations.length, 0);
  const bobView = await bob.sync();
  assert.ok(
    bob
      .notes(bobView)
      .some((note) => note.cm === sent.commitment && note.kind === "claimable"),
    "Bob can claim the payment recovered from its memo",
  );
  const imported = await bob.importPayment(sent.file);
  assert.equal(imported.onChain, true);
  const claimed = await bob.claim(bobSigner, sent.commitment);
  assert.equal(await shares(bob, ETH), pay);
  assert.ok(claimed.commitment);
  const directPool = new Contract(contracts.pool, SEAL_POOL_ABI, rpc);
  const recipient = keys[0];
  const sender = await bobSigner.getAddress();
  const beforeBlock = await rpc.getBlockNumber();
  const before = { blockTag: beforeBlock };
  const sharesToBurn = pay / 2n;
  const quotedPayout: bigint = await directPool.previewRedeem(
    ETH,
    sharesToBurn,
    before,
  );
  const withdrawn = await bob.withdraw(
    bobSigner,
    ETH,
    sharesToBurn,
    recipient,
    1n,
  );
  assert.equal(withdrawn.consolidations.length, 0);
  assert.ok(withdrawn.transactionHash);
  const receipt = await rpc.getTransactionReceipt(withdrawn.transactionHash);
  const transaction = await rpc.getTransaction(withdrawn.transactionHash);
  assert.ok(receipt && transaction);
  assert.equal(receipt.status, 1);
  assert.equal(receipt.blockNumber, beforeBlock + 1);
  assert.equal(receipt.from, sender);
  assert.equal(receipt.to, contracts.pool);
  const call = directPool.interface.parseTransaction(transaction);
  assert.ok(call);
  assert.equal(call.name, "transact");
  assert.equal(call.args.recipient, recipient);
  assert.equal(call.args.relayer, ZeroAddress);
  assert.equal(call.args.fee, 0n);
  const pv = call.args.pv as readonly bigint[];
  const selectedRoot = pvDigest(pv, 0);
  const nullifiers = [pvDigest(pv, 8), pvDigest(pv, 16)];
  const after = { blockTag: receipt.blockNumber };
  const rootBefore: bigint = await directPool.rootTime(selectedRoot, before);
  const rootAfter: bigint = await directPool.rootTime(selectedRoot, after);
  const currentRoot: string = await directPool.currentRoot(before);
  const settledBlock = await rpc.getBlock(receipt.blockNumber);
  assert.ok(settledBlock);
  if (rootBefore === 0n) {
    assert.equal(selectedRoot, currentRoot);
    assert.equal(rootAfter, BigInt(settledBlock.timestamp));
  } else {
    assert.equal(rootAfter, rootBefore);
  }
  const spentBefore = await Promise.all(
    nullifiers.map((nf) => directPool.nullifierSpent(nf, before)),
  );
  const spentAfter = await Promise.all(
    nullifiers.map((nf) => directPool.nullifierSpent(nf, after)),
  );
  assert.deepEqual(spentBefore, [false, false]);
  assert.deepEqual(spentAfter, [true, true]);
  const sharesBefore: bigint = await directPool.totalShares(ETH, before);
  const sharesAfter: bigint = await directPool.totalShares(ETH, after);
  assert.equal(sharesBefore - sharesAfter, sharesToBurn);
  const recipientBefore = await rpc.getBalance(recipient, beforeBlock);
  const recipientAfter = await rpc.getBalance(recipient, receipt.blockNumber);
  const senderBefore = await rpc.getBalance(sender, beforeBlock);
  const senderAfter = await rpc.getBalance(sender, receipt.blockNumber);
  assert.notEqual(sender, recipient);
  assert.equal(recipientAfter - recipientBefore, quotedPayout);
  assert.equal(senderBefore - senderAfter, receipt.fee);
  assert.equal(await shares(bob, ETH), pay - sharesToBurn);
  assert.equal(await shares(alice, ETH), ethShares - pay);

  console.log(
    "DIRECT_WITHDRAW " +
      JSON.stringify({
        forkBlock,
        forkHash: forkHeader.hash,
        receipt: receipt.toJSON(),
        verifier: await directPool.verifier(before),
        position: ETH,
        selectedRoot,
        currentRoot,
        rootTime: [rootBefore.toString(), rootAfter.toString()],
        nullifiers,
        spentBefore,
        spentAfter,
        shares: [sharesBefore.toString(), sharesAfter.toString()],
        recipient,
        recipientBalance: [
          recipientBefore.toString(),
          recipientAfter.toString(),
        ],
        senderBalance: [senderBefore.toString(), senderAfter.toString()],
        payout: quotedPayout.toString(),
        gasCost: receipt.fee.toString(),
      }),
  );

  if (aave) {
    say("3. pending USDC payment from Aave: claim, withdraw");
    const usdcShares = await shares(alice, USDC_AAVE);
    const usdcPay = usdcShares / 5n;
    const out = await alice.transfer(
      aliceSigner,
      USDC_AAVE,
      usdcPay,
      bob.paymentAddress(),
    );
    await bob.importPayment(out.file);
    await bob.claim(bobSigner, out.commitment);
    assert.equal(await shares(bob, USDC_AAVE), usdcPay);
    const held = await usdc.balanceOf(keys[0]);
    await bob.withdraw(bobSigner, USDC_AAVE, usdcPay, keys[0], 1n);
    assert.ok((await usdc.balanceOf(keys[0])) > held, "Bob's USDC arrives");
    assert.equal(await shares(bob, USDC_AAVE), 0n);
  }

  say("4. direct payment to Bob's SEAL address, found through the memo store");
  const direct = await alice.directSend(
    aliceSigner,
    usdcPosition,
    12_345n,
    bob.paymentAddress(),
  );
  await bob.sync();
  assert.ok(
    bob.state.notes.some((n) => n.cm === direct.commitment),
    "Bob found it by its memo",
  );
  assert.equal(await shares(bob, usdcPosition), 12_345n);

  if (aave) {
    say("5. reclaim after seven days");
    const pending = await alice.transfer(
      aliceSigner,
      ETH_AAVE,
      1_000_000n,
      bob.paymentAddress(),
    );
    await assert.rejects(
      alice.reclaim(aliceSigner, pending.commitment),
      RefundNotReadyError,
    );
    await assert.rejects(
      alice.reclaim(aliceSigner, pending.commitment),
      RefundNotReadyError,
    );
    await rpc.send("evm_increaseTime", [7 * 24 * 3600 + 60]);
    await rpc.send("evm_mine", []);
    const before5 = await shares(alice, ETH_AAVE);
    await alice.reclaim(aliceSigner, pending.commitment);
    assert.equal(await shares(alice, ETH_AAVE), before5 + 1_000_000n);
    const payments = await alice.payments();
    assert.equal(
      payments.find((p) => p.commitment === pending.commitment)?.status,
      "spent",
    );
  }

  say("6. automatic consolidation");
  for (let i = 0; i < 3; i++)
    await alice.deposit(aliceSigner, usdcPosition, parseUnits("100", 6), 1n);
  const view = await alice.sync();
  const notes = alice.spendable(view, usdcPosition);
  assert.ok(notes.length >= 4, "four USDC notes");
  const want = notes[0].shares + notes[1].shares + 1n;
  const held6 = await usdc.balanceOf(keys[0]);
  const merged = await alice.withdraw(
    aliceSigner,
    usdcPosition,
    want,
    keys[0],
    1n,
  );
  assert.equal(merged.consolidations.length, 1, "one consolidation first");
  assert.ok((await usdc.balanceOf(keys[0])) > held6);

  if (aave) {
    const [from, to] = rehearsal ? [ETH, ETH_AAVE] : [USDC_IDLE, USDC_AAVE];
    say(`7. convert ${rehearsal ? "ETH" : "USDC"} idle to Aave`);
    const idle = await shares(alice, from);
    const aaveBefore = await shares(alice, to);
    await alice.convert(aliceSigner, from, to, idle / 2n, 1n);
    assert.equal(await shares(alice, from), idle - idle / 2n);
    assert.ok(
      (await shares(alice, to)) > aaveBefore,
      "the converted note is Alice's",
    );
  }

  say("8. recovery from the words");
  const balances = (await alice.balances()).map((b) => [
    b.position.id,
    b.shares,
  ]);
  const recovered = wallet("alice-recovered", ALICE);
  await recovered.rebuild();
  assert.deepEqual(
    (await recovered.balances()).map((b) => [b.position.id, b.shares]),
    balances,
  );
  const label = (id: string) => {
    const p = config.positions.find((x) => x.id === id)!;
    return `${p.symbol} ${p.mode}`;
  };
  console.log(
    `   ${balances.map(([id, s]) => `${label(id as string)}: ${s}`).join("; ")}`,
  );

  say("9. payment link: Bob claims it from its file");
  const link = await alice.transfer(aliceSigner, ETH, 10_000_000n, "link");
  assert.equal(link.file.kind, "link");
  assert.ok(link.file.linkSk);
  const bobEth = await shares(bob, ETH);
  await bob.importPayment(JSON.parse(JSON.stringify(link.file)));
  await bob.claim(bobSigner, link.commitment);
  assert.equal(await shares(bob, ETH), bobEth + 10_000_000n);

  say("10. the adapters agree: intent, sponsored deposit, deposit address");
  const now = BigInt((await rpc.getBlock("latest"))!.timestamp);
  const request = {
    sellPosition: ETH,
    buyPosition: usdcPosition,
    sellShares: 50_000_000n,
    startAmount: 2_000_000n,
    endAmount: 1_000_000n,
    auctionStart: now,
    auctionEnd: now + 1800n,
    expiresAt: now + 3600n,
  };
  const prepared = await alice.prepareIntent(request);
  const intents = new Contract(
    contracts.intentAdapter,
    INTENT_ADAPTER_ABI,
    rpc,
  );
  assert.equal(
    await intents.intentHash(intentTuple(prepared.intent)[0]),
    prepared.id,
  );
  const [validId, credit] = await intents.validate(
    intentTuple(prepared.intent),
  );
  assert.equal(validId, prepared.id);
  assert.ok(credit >= request.endAmount);
  const placed = await alice.placeIntent(request, { prepared });
  assert.equal(placed.id, prepared.id);
  assert.equal((await alice.intents())[0].status, "open");
  assert.equal(
    alice
      .spendable(await alice.sync(), ETH)
      .some((n) => prepared.notes.includes(n.cm)),
    false,
    "the intent's note is reserved",
  );
  const deposits = new Contract(
    contracts.depositAdapter,
    DEPOSIT_ADAPTER_ABI,
    rpc,
  );
  const sponsored: DepositRequest = {
    owner: keys[1],
    position: usdcPosition,
    amount: "1000000",
    precommitment: `0x${"11".repeat(32)}`,
    minShares: "1",
    memoHash: ZeroHash,
    hint: `0x01${"22".repeat(31)}`,
    executor: keys[0],
    maxFee: "1000",
    nonce: "0",
    deadline: (now + 600n).toString(),
  };
  assert.equal(
    await deposits.depositDigest(depositRequestTuple(sponsored)),
    depositDigest(FORK_CHAIN_ID, contracts.depositAdapter, sponsored),
  );
  const keysOfAlice = wordKeys(ALICE);
  const address = deriveDepositAddress({
    helpers: prover,
    words: ALICE,
    depositKey: keysOfAlice.depositAddressKey,
    recoveryKey: keysOfAlice.recoveryKey,
    chainId: BigInt(FORK_CHAIN_ID),
    pool: contracts.pool,
    factory: contracts.depositAddressFactory,
    position: usdcPosition,
    index: 0,
    fees: { maxFee: 1_000_000n, maxFeeBps: 50 },
  });
  const factory = new Contract(
    contracts.depositAddressFactory,
    DEPOSIT_ADDRESS_FACTORY_ABI,
    rpc,
  );
  assert.equal(
    await factory.addressOf(depositTermsTuple(address.terms)),
    address.address,
  );

  say("11. relayed: transfer, withdraw, and a consolidation pair");
  const relayerKey = keys[0];
  const relayerSigner = await rpc.getSigner(relayerKey);
  const submissionSeed = new Uint8Array(32).fill(9);
  const submissionKey = new XWingKey(submissionSeed, "submission");
  const feeBlind = [1, 2, 3, 4, 5, 6, 7];
  const feePre = prover.precommitment(prover.accountPk(BOB), feeBlind);
  const poolContract = new Contract(
    contracts.pool,
    SEAL_POOL_ABI,
    relayerSigner,
  );
  const relayed: { operation: string; size: number; txs: string[] }[] = [];
  /** A quote as the relayer would give it; `submit` opens the envelope and sends each action. */
  const localRelay = async (operation: RelayOperation, position: string) => {
    const head = (await rpc.getBlock("latest"))!.timestamp;
    const quote: RelayQuote = {
      id: hexlify(randomBytes(32)).slice(2),
      operation,
      chainId: String(FORK_CHAIN_ID),
      pool: contracts.pool.toLowerCase(),
      relayer: relayerKey.toLowerCase(),
      feePosition: position,
      fee: operation === "withdraw" ? "1000" : "777",
      ...(operation === "withdraw" ? {} : { feeNote: { pre: feePre } }),
      newRoot: true,
      deadline: String(head + 600),
      sizeClass: relaySizeClass(operation),
      transport: "private-queue",
      submissionKey: `0x${Buffer.from(submissionKey.publicKey).toString("hex")}`,
      networkCost: {},
      signature: "0x",
    };
    const relay: PositionActionRelay = {
      executor: quote.relayer,
      deadline: BigInt(quote.deadline),
      feePosition: position,
      ...(operation === "withdraw"
        ? { publicFee: BigInt(quote.fee) }
        : { fee: { precommitment: feePre, shares: BigInt(quote.fee) } }),
      // Its executor pays the inline commit of a current root itself.
      newRoot: true,
      next: (op, at) => localRelay(op, at),
      submit: async (op, proof, memo, paying) => {
        assert.equal(op, operation);
        const { envelope } = relayEnqueue(
          quote,
          paying ? [paying, { proof, memo }] : [{ proof, memo }],
        );
        // The relayer's side: open, unframe, check the fee note, send.
        const kem = Buffer.from(envelope.kemCiphertext.slice(2), "hex");
        const shared = (await submissionKey.decapsulate(kem))!;
        const symmetric = hkdf(
          sha256,
          shared,
          Buffer.concat([kem, submissionKey.publicKey]),
          new TextEncoder().encode("seal.xwing.relay-key"),
          32,
        );
        const frame = chacha20poly1305(
          symmetric,
          Buffer.from(envelope.nonce.slice(2), "hex"),
          relayAad(quote.id, quote.chainId, quote.pool),
        ).decrypt(fromBase64(envelope.ciphertext));
        assert.equal(frame.length, quote.sizeClass);
        const { submission, attachments } = unframeRelaySubmission(frame);
        const hex = (i: number) =>
          `0x${Buffer.from(attachments[i]).toString("hex")}`;
        const txs: string[] = [];
        for (const action of submission.request.actions) {
          assert.equal(action.relayer, quote.relayer);
          assert.equal(action.expiry, quote.deadline);
          assert.equal(memoHash(hex(action.memo)), action.memoHash);
          await memos.put(hex(action.memo));
          if (action.kind === "transact") {
            if (quote.feeNote) {
              const cm2 = pvDigest(action.pv, 40);
              assert.equal(
                cm2,
                prover.noteCommitment(position, quote.fee, feePre),
                "output 2 pays the relayer's fee note",
              );
            } else assert.equal(action.fee, quote.fee);
            const tx = await poolContract.transact(
              hex(action.proof),
              action.pv,
              action.recipient,
              action.relayer,
              action.fee,
              action.actionHash,
              action.memoHash,
              action.hint,
              action.expiry,
            );
            txs.push((await tx.wait()).hash);
          } else {
            const tx = await poolContract.consolidate(
              hex(action.proof),
              action.pv,
              action.relayer,
              action.memoHash,
              action.hint,
              action.expiry,
            );
            txs.push((await tx.wait()).hash);
          }
        }
        relayed.push({ operation: op, size: frame.length, txs });
        return { transactionHash: txs[0] };
      },
    };
    return relay;
  };
  const aliceRelayed = new PositionWallet({
    ...alice.options,
    state: saved.get("alice"),
    pollMilliseconds: 200,
  });
  const bobRelayed = new PositionWallet({
    ...bob.options,
    state: saved.get("bob"),
    pollMilliseconds: 200,
  });
  // Alice's large ETH note is held by her open intent: fresh notes for the relayed flows.
  for (let i = 0; i < 3; i++)
    await aliceRelayed.deposit(aliceSigner, ETH, parseEther("0.01"), 1n);
  const relayedPay = 5_000_000n;
  const bobBefore = await shares(bobRelayed, ETH);
  const paid = await aliceRelayed.transfer(
    undefined,
    ETH,
    relayedPay,
    bob.paymentAddress(),
    await localRelay("transfer", ETH),
  );
  await bobRelayed.importPayment(paid.file);
  await bobRelayed.claim(
    undefined,
    paid.commitment,
    await localRelay("transfer", ETH),
  );
  // The claim paid the relayer 777 shares of the payment.
  assert.equal(await shares(bobRelayed, ETH), bobBefore + relayedPay - 777n);
  const eth0 = await rpc.getBalance(keys[2]);
  await bobRelayed.withdraw(
    undefined,
    ETH,
    relayedPay - 777n,
    keys[2],
    1n,
    await localRelay("withdraw", ETH),
  );
  assert.ok(
    (await rpc.getBalance(keys[2])) > eth0,
    "Bob's relayed withdrawal arrives",
  );
  const ethNotes = aliceRelayed.spendable(
    await aliceRelayed.sync(),
    ETH,
  ).length;
  assert.ok(ethNotes >= 3);
  const ethBefore = await shares(aliceRelayed, ETH);
  const merge = await aliceRelayed.consolidate(
    undefined,
    ETH,
    await localRelay("consolidate", ETH),
  );
  assert.equal(
    aliceRelayed.spendable(await aliceRelayed.sync(), ETH).length,
    ethNotes - merge.notes - 1 + 2,
    "the merged note and the fee transact's change",
  );
  assert.equal(await shares(aliceRelayed, ETH), ethBefore - 777n);
  assert.deepEqual(
    relayed.map((r) => [r.operation, r.size, r.txs.length]),
    [
      ["transfer", 98_304, 1],
      ["transfer", 98_304, 1],
      ["withdraw", 98_304, 1],
      ["consolidate", 196_608, 2],
    ],
  );
  submissionKey.close();

  console.log("\nNode proving times (single thread):");
  for (const t of times)
    console.log(
      `  ${t.kind.padEnd(12)} ${(t.ms / 1000).toFixed(1).padStart(6)} s  ${t.step}`,
    );
  const avg = (kind: string) => {
    const xs = times.filter((t) => t.kind === kind).map((t) => t.ms);
    return xs.length
      ? `${(xs.reduce((a, b) => a + b, 0) / xs.length / 1000).toFixed(1)} s over ${xs.length}`
      : "none";
  };
  console.log(
    `  mean transact ${avg("transact")}; consolidate ${avg("consolidate")}`,
  );
  console.log("\nThe hash-based SDK on the fork: every flow passed.");
} finally {
  rpc.destroy();
  await anvil.stop();
}
