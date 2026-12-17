/**
 * `just test-stark-sdk`: the SDK's `@seal-pool/sdk/stark` `PositionWallet` against the hash-based
 * SealPool on a local Anvil fork of Ethereum mainnet, with real proofs from the pinned Node prover
 * (`releases/prover/seal-wasm/pkg`, what `@seal-pool/prover/node` instantiates).
 *
 * Two accounts of 24 words, Alice and Bob, each with a funded Anvil key, run straight against the
 * pool and its adapters (no relayer):
 * With `--rehearsal RUN`, restore the activated deployment on this suite's own development
 * fork. First check a deposit and self-paid exit for each launch position. Compare the proof's
 * public values with the transaction, pool events and state at the two adjacent blocks.
 *  1. Alice deposits ETH and USDC into their listed positions.
 *  2. Alice pays Bob ETH as a pending payment; Bob's memo scan recovers its opening, he imports the
 *     payment file, claims it and withdraws part of it to a separate recipient.
 *  3. The same with USDC from Alice's Aave position. Lose the withdrawal receipt and
 *     recover the transaction from the saved account and pool history.
 *  4. Bob finds a direct payment through the memo store. A fresh wallet without that store
 *     recovers the same note from the file Alice exports after a restart.
 *  5. Alice pays Bob ETH from Aave, which Bob never claims: her reclaim is refused before seven
 *     days, then succeeds after time travel.
 *  6. Alice makes four USDC notes. With memo uploads offline, her wallet consolidates
 *     and withdraws more than two notes hold.
 *  7. Alice converts idle USDC (ETH on the launch profile) to Aave through ConvertAdapter.
 *  8. Recovery: a new wallet of Alice's words with no saved state and a new pool history rebuilds
 *     the same balances.
 *  9. Alice pays a payment link; Bob claims it from its file.
 * 10. Alice places an intent and reserves its note. Bob proves one against a new root committed
 *     for the note he just claimed. IntentAdapter.validate accepts both. The sponsored-deposit
 *     digest and a deposit address match the contracts.
 * 11. Relayed, by an in-process relayer that follows the wire contract (#558,
 *     scripts/tests/fixtures/relayer-wire/hash-based): it quotes, opens each sealed frame with its
 *     submission key and sends the actions from its own key. Alice pays Bob through it (fee note),
 *     Bob withdraws through it (public fee) with no signer of his own, and Alice consolidates
 *     through it (the fee transact and the consolidation in one 192 KiB frame).
 * 12. Alice cancels her intent. Alice and Bob prove an RFQ leg each, restart from their saved
 *     states and settle the pair. Check both debits, both credits and the spent inputs.
 * It prints each proof's Node proving time.
 *
 * For the Rust service, run the separate relayer-seal-fork.ts suite.
 *
 * Upstream RPC: `ETHEREUM_MAINNET_RPC`, else the Ethereum profile's `publicRpc`.
 */
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { checkAaveDeposit } from "../support/aave-supply.ts";
import { checkHolderWithdrawal } from "../support/holder-withdrawal.ts";
import { rehearsalFork, rehearsalPool } from "../../lib/rehearsal-fork.ts";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import {
  Contract,
  JsonRpcProvider,
  VoidSigner,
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
import { marketSettlement } from "../support/market-settlement.ts";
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
  // Exercise the Aave USDC path in the payment flow and both modes in the exit checks.
  if (rehearsal)
    assert.ok(
      aave && ids.has(ETH) && ids.has(USDC_IDLE),
      "Missing Ethereum launch position",
    );
  const usdcPosition = rehearsal ? USDC_AAVE : USDC_IDLE;
  console.log(
    `Positions: ${config.positions.map((p) => `${p.symbol} ${p.mode}`).join(", ")}`,
  );

  const prover = await loadProver();
  const prove = nodeProve(prover);
  const memos = memoryMemoStore();
  const saved = new Map<string, PositionWalletState>();
  const wallet = (
    name: string,
    words: string,
    state?: PositionWalletState,
    store = memos,
  ) =>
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
      memos: store,
      state,
      save: async (s) => void saved.set(name, s),
      onProof: (kind, proof) => {
        times.push({ step, kind, ms: proof.ms });
        console.log(`   ${kind} proof: ${(proof.ms / 1000).toFixed(1)} s`);
      },
    });
  function resume(name: "alice" | "bob") {
    const state = saved.get(name);
    assert.ok(state, `Missing saved state for ${name}`);
    return wallet(name, name === "alice" ? ALICE : BOB, structuredClone(state));
  }
  const alice = wallet("alice", ALICE);
  let bob = wallet("bob", BOB);
  const aliceSigner: Signer = await rpc.getSigner(keys[1]);
  const bobSigner: Signer = await rpc.getSigner(keys[2]);
  const shares = async (w: PositionWallet, id: string) =>
    (await w.balances()).find((b) => b.position.id === id)?.shares ?? 0n;

  const pool = new Contract(contracts.pool, SEAL_POOL_ABI, rpc);
  const recipient = keys[0];
  const bobAddress = await bobSigner.getAddress();

  const scope = prover.scope(BigInt(FORK_CHAIN_ID), contracts.pool);
  const checkWithdrawal = (
    hash: string | undefined,
    sender: string,
    position: string,
    burned: bigint,
  ) => {
    assert.ok(hash);
    const asset = config.positions.find((p) => p.id === position);
    assert.ok(asset);
    return checkHolderWithdrawal(rpc, hash, {
      pool: contracts.pool,
      sender,
      recipient,
      position,
      token: asset.token,
      burned,
      scope,
    });
  };

  async function verifyLaunchExits(manifestSha256: string) {
    say("Check deposits and direct exits for every launch position");
    for (const { id, token, symbol, mode, decimals } of config.positions) {
      const amount = parseUnits("1", decimals);
      const native = token === ZeroAddress;
      if (!native) await fundLocalToken(rpc, anvil.url, token, keys[2], amount);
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
      const depositReceipt = await rpc.getTransactionReceipt(
        deposit.transactionHash,
      );
      assert.ok(depositReceipt && depositReceipt.status === 1);
      const supply =
        mode === "aave"
          ? await checkAaveDeposit(
              rpc,
              contracts.pool,
              id,
              native ? MAINNET.weth : token,
              MAINNET.aavePool,
              depositReceipt.blockNumber,
              amount,
              deposit.shares,
            )
          : undefined;
      const preview: bigint = await pool.previewRedeem(id, deposit.shares);
      if (supply) assert.ok(preview >= supply.preview);
      else assert.equal(preview, amount);
      const withdrawn = await bob.withdraw(
        bobSigner,
        id,
        deposit.shares,
        recipient,
        preview,
      );
      assert.equal(withdrawn.consolidations.length, 0);
      const {
        receipt: tx,
        assets,
        evidence,
        recipientBalance,
        totalShares,
      } = await checkWithdrawal(
        withdrawn.transactionHash,
        bobAddress,
        id,
        deposit.shares,
      );
      assert.ok(assets >= preview);
      if (mode === "idle") assert.equal(assets, amount);
      assert.equal(await shares(bob, id), 0n);
      assert.equal(await pool.totalShares(id), atStart);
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
            block: tx.blockNumber,
            blockHash: tx.blockHash,
            depositAssets: amount.toString(),
            scaledBalance: supply?.scaledAfter.toString(),
            normalizedIncomeRay: supply?.index.toString(),
            shares: deposit.shares.toString(),
            preview: preview.toString(),
            totalShares,
            balances: recipientBalance,
            gasUsed: tx.gasUsed.toString(),
            ...evidence,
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
  const sender = resume("alice");
  const payment = await sender.exportPayment(sent.commitment);
  assert.deepEqual(payment, sent.file);
  await assert.rejects(
    sender.exportDirect(sent.commitment),
    /Not a direct payment/,
  );
  await assert.rejects(
    sender.importPayment(payment),
    /addressed to another account/,
  );
  const imported = await bob.importPayment(payment);
  assert.equal(imported.onChain, true);
  const claimed = await bob.claim(bobSigner, sent.commitment);
  assert.equal(await shares(bob, ETH), pay);
  assert.ok(claimed.commitment);
  const beforeBlock = await rpc.getBlockNumber();
  const before = { blockTag: beforeBlock };
  const sharesToBurn = pay / 2n;
  const quotedPayout: bigint = await pool.previewRedeem(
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
  const { receipt, assets, evidence, totalShares, recipientBalance } =
    await checkWithdrawal(
      withdrawn.transactionHash,
      bobAddress,
      ETH,
      sharesToBurn,
    );
  assert.equal(receipt.blockNumber, beforeBlock + 1);
  assert.equal(assets, quotedPayout);
  assert.equal(await shares(bob, ETH), pay - sharesToBurn);
  assert.equal(await shares(alice, ETH), ethShares - pay);

  console.log(
    "DIRECT_WITHDRAW " +
      JSON.stringify({
        forkBlock,
        forkHash: forkHeader.hash,
        manifestSha256: rehearsal?.manifestSha256,
        receipt: receipt.toJSON(),
        ...evidence,
        position: ETH,
        shares: totalShares,
        recipientBalance,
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
    // Send and mine the real withdrawal. Lose only the reply to wait().
    const disconnected = new Error("Lost the withdrawal receipt");
    const interrupted = new VoidSigner(bobAddress, rpc);
    let hash: string | undefined;
    interrupted.sendTransaction = async (request) => {
      const tx = await bobSigner.sendTransaction(request);
      hash = tx.hash;
      const wait = tx.wait.bind(tx);
      tx.wait = async () => {
        await wait();
        throw disconnected;
      };
      return tx;
    };
    await assert.rejects(
      bob.withdraw(interrupted, USDC_AAVE, usdcPay, recipient, 1n),
      (error) => error === disconnected,
    );
    assert.ok(hash);
    const pending = saved.get("bob");
    assert.ok(pending);
    const record = pending.inFlight.find((r) => r.transactionHash === hash);
    assert.equal(record?.state, "broadcast");
    assert.equal(record.notes.length, 1);
    await checkWithdrawal(hash, bobAddress, USDC_AAVE, usdcPay);

    bob = resume("bob");
    assert.equal(await shares(bob, USDC_AAVE), 0n);
    assert.equal(
      bob.inFlight().find((r) => r.id === record.id)?.state,
      "mined",
    );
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

  const exported = await resume("alice").exportDirect(direct.commitment);
  assert.deepEqual(exported, direct.file);
  const fromFile = wallet("bob-file", BOB, undefined, memoryMemoStore());
  assert.equal(await shares(fromFile, usdcPosition), 0n);
  await assert.rejects(alice.importDirect(exported), /to another account/);
  await assert.rejects(
    fromFile.importDirect({ ...exported, shares: "12346" }),
    /commitment does not match/,
  );
  assert.equal(await shares(fromFile, usdcPosition), 0n);
  const restored = await fromFile.importDirect(
    JSON.parse(JSON.stringify(exported)),
  );
  assert.equal(restored.onChain, true);
  assert.equal(restored.commitment, direct.commitment);
  assert.equal(await shares(fromFile, usdcPosition), 12_345n);
  await fromFile.importDirect(exported);
  assert.equal(await shares(fromFile, usdcPosition), 12_345n);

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

  say("6. self-paid consolidation and withdrawal with memo uploads offline");
  for (let i = 0; i < 3; i++)
    await alice.deposit(aliceSigner, usdcPosition, parseUnits("100", 6), 1n);
  const view = await alice.sync();
  const notes = alice.spendable(view, usdcPosition);
  assert.ok(notes.length >= 4, "four USDC notes");
  const want = notes[0].shares + notes[1].shares + 1n;
  let coverUploads = 0;
  alice.options.memos = {
    get: memos.get,
    async put() {
      coverUploads++;
      throw new Error("Memo store offline");
    },
  };
  const merged = await alice.withdraw(
    aliceSigner,
    usdcPosition,
    want,
    keys[0],
    1n,
  );
  alice.options.memos = memos;
  assert.equal(coverUploads, 2, "both actions attempted cover delivery");
  assert.equal(merged.consolidations.length, 1, "one consolidation first");
  await checkWithdrawal(
    merged.transactionHash,
    await aliceSigner.getAddress(),
    usdcPosition,
    want,
  );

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
  const linkShares = 10_000_000n;
  const link = await alice.transfer(aliceSigner, ETH, linkShares, "link");
  assert.equal(link.file.kind, "link");
  assert.ok(link.file.linkSk);
  const bobEth = await shares(bob, ETH);
  const linkFile = await resume("alice").exportPayment(link.commitment);
  assert.deepEqual(linkFile, link.file);
  const { linkSk, ...incomplete } = linkFile;
  assert.ok(linkSk);
  await assert.rejects(bob.importPayment(incomplete), /link's key is missing/);
  await bob.importPayment(JSON.parse(JSON.stringify(linkFile)));
  const fromLink = await bob.claim(bobSigner, link.commitment);
  assert.equal(await shares(bob, ETH), bobEth + linkShares);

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

  // The previous root includes the link, but not Bob's new note from claiming it.
  const notesFromLink = [fromLink.commitment];
  assert.equal(bob.commitsRoot(ETH, linkShares, notesFromLink), true);
  let commits = 0;
  const writer = new Contract(contracts.pool, SEAL_POOL_ABI, bobSigner);
  const deferred = await bob.prepareIntent({
    ...request,
    sellShares: linkShares,
    notes: notesFromLink,
    rootCommit: {
      async commit() {
        commits++;
        await (await writer.commitRoot()).wait();
      },
    },
  });
  assert.equal(commits, 1);
  assert.deepEqual(deferred.notes, notesFromLink);
  assert.equal(bob.commitsRoot(ETH, linkShares, notesFromLink), false);
  const [deferredId] = await intents.validate(intentTuple(deferred.intent));
  assert.equal(deferredId, deferred.id);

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

  say("12. cancel the intent and settle two RFQ legs across wallet restarts");
  await marketSettlement({
    rpc,
    signer: aliceSigner,
    adapter: contracts.rfqAdapter,
    eth: ETH,
    usdc: usdcPosition,
    order: prepared,
    resume,
  });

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
