import assert from "node:assert/strict";
import {
  hexlify,
  makeError,
  VoidSigner,
  randomBytes,
  type JsonRpcProvider,
  type Signer,
} from "ethers";
import type { PositionWallet, PreparedIntent } from "@seal-pool/sdk/stark";

type Account = "alice" | "bob";

interface MarketFork {
  rpc: JsonRpcProvider;
  resume: (account: Account) => PositionWallet;
  signer: Signer;
  adapter: string;
  eth: string;
  usdc: string;
  order: PreparedIntent;
}

async function balance(wallet: PositionWallet, id: string) {
  const positions = await wallet.balances();
  return positions.find((b) => b.position.id === id)?.shares ?? 0n;
}

/** Use the same open intent and notes as the preceding SDK fork exercises. */
export async function marketSettlement({
  rpc,
  resume,
  signer,
  adapter,
  eth,
  usdc,
  order,
}: MarketFork) {
  const owner = resume("alice");
  // balances() excludes the intent's inputs. Reconcile those shares separately.
  const pending = await owner.sync();
  const held = owner.notes(pending).filter((n) => order.notes.includes(n.cm));
  assert.ok(held.length > 0);
  assert.equal(held.length, order.notes.length);
  for (const note of held) {
    assert.equal(note.position, eth);
    assert.ok(!note.spent && order.nullifiers.includes(note.nf));
  }
  const available = await balance(owner, eth);
  const makerETH = available + held.reduce((total, n) => total + n.shares, 0n);
  assert.equal(
    (await owner.intents()).find((i) => i.id === order.id)?.status,
    "open",
  );

  // Decline a real cancellation after proving. Reopen the saved wallet and
  // check that the order and its reserved notes survive the failed attempt.
  const declined = makeError("Declined cancellation", "ACTION_REJECTED", {
    action: "sendTransaction",
    reason: "rejected",
  });
  class DecliningSigner extends VoidSigner {
    override async sendTransaction(): Promise<never> {
      throw declined;
    }
  }
  const decline = new DecliningSigner(await signer.getAddress(), rpc);
  await assert.rejects(
    owner.cancelIntent(decline, order.id),
    (error: unknown) => error === declined,
  );
  const retry = resume("alice");
  const open = (await retry.intents()).find((i) => i.id === order.id);
  assert.equal(open?.status, "open");
  assert.equal(open.cancelled, undefined);
  assert.equal(await balance(retry, eth), available);
  assert.equal(
    retry
      .spendable(await retry.sync(), eth)
      .some((n) => order.notes.includes(n.cm)),
    false,
  );
  const cancelled = await retry.cancelIntent(signer, order.id);
  assert.ok(cancelled.transactionHash);

  // The cancellation spends a reserved input back to the same account. Public
  // gas is paid by the signer. No private shares should have left the account.
  const maker = resume("alice");
  const record = (await maker.intents()).find((i) => i.id === order.id);
  assert.equal(record?.status, "cancelled");
  assert.equal(record.cancelled, cancelled.transactionHash);
  assert.equal(await balance(maker, eth), makerETH);
  const view = await maker.sync();
  assert.equal(held.filter((n) => view.isSpent(n.nf)).length, 1);

  const taker = resume("bob");
  const dollars = maker.spendable(view, usdc)[0];
  const ether = taker.spendable(await taker.sync(), eth)[0];
  assert.ok(dollars?.shares > 1n && ether?.shares > 1n);
  const initial = {
    makerUSDC: await balance(maker, usdc),
    takerETH: await balance(taker, eth),
    takerUSDC: await balance(taker, usdc),
  };
  const deadline = view.time + 3600;
  const nonce = hexlify(randomBytes(32));
  // Each party picks its leg's notes first: it receives at the `credit.rho` owner of the first.
  // The taker asks two desks, each with its own precommitment, and takes the second desk's quote.
  const makerAsk = await maker.rfqReceive(usdc, dollars.shares / 2n);
  const takerAsk = await taker.rfqReceive(eth, ether.shares / 2n, 2);
  assert.equal(takerAsk.precommitments.length, 2);
  assert.notEqual(takerAsk.precommitments[0], takerAsk.precommitments[1]);
  const sold = maker
    .spendable(view, usdc)
    .find((n) => n.cm === makerAsk.notes[0]);
  const bought = taker
    .spendable(await taker.sync(), eth)
    .find((n) => n.cm === takerAsk.notes[0]);
  assert.ok(sold && bought);
  const toMaker = {
    position: eth,
    shares: ether.shares / 2n,
    precommitment: makerAsk.precommitment,
  };
  const toTaker = {
    position: usdc,
    shares: dollars.shares / 2n,
    precommitment: takerAsk.precommitments[1],
  };

  // Resumed: nothing was saved, the words derive the same precommitment from the same note.
  const offer = {
    role: "maker",
    nonce,
    deadline,
    pay: toTaker,
    receive: toMaker,
    notes: makerAsk.notes,
  } as const;
  const seller = resume("alice");
  await assert.rejects(
    seller.proveRfqLeg({ ...offer, deadline: view.time }),
    /deadline has passed/,
  );
  await assert.rejects(
    seller.proveRfqLeg({ ...offer, receive: toTaker }),
    /not made for these notes/,
  );
  const first = await seller.proveRfqLeg(offer);
  const second = await resume("bob").proveRfqLeg({
    role: "taker",
    nonce,
    deadline,
    pay: toMaker,
    receive: toTaker,
    notes: takerAsk.notes,
  });
  assert.deepEqual(first.terms, second.terms);
  assert.equal(first.tradeHash, second.tradeHash);
  assert.equal(first.pays, second.receives);
  assert.equal(first.receives, second.pays);

  // A restart between proving and submitting must preserve both reservations.
  const ready = resume("alice");
  await assert.rejects(ready.proveRfqLeg(offer), /not spendable/);
  for (const [actor, note] of [
    [ready, sold],
    [resume("bob"), bought],
  ] as const) {
    const staged = await actor.sync();
    assert.equal(staged.isSpent(note.nf), false);
    assert.ok(
      !actor.spendable(staged, note.position).some((n) => n.cm === note.cm),
    );
  }
  const hash = await ready.settleRfq(
    signer,
    first.leg,
    second.leg,
    first.terms,
  );
  const receipt = await rpc.getTransactionReceipt(hash);
  assert.equal(receipt?.status, 1);
  assert.equal(receipt.to?.toLowerCase(), adapter.toLowerCase());

  // Confirm the change at the settlement block, independently of local reservations.
  for (const nf of [sold.nf, bought.nf]) {
    assert.equal(
      await ready.pool.nullifierSpent(nf, {
        blockTag: receipt.blockNumber - 1,
      }),
      false,
    );
    assert.equal(
      await ready.pool.nullifierSpent(nf, { blockTag: receipt.blockNumber }),
      true,
    );
  }
  const paid = resume("alice");
  const received = resume("bob");
  assert.equal(await balance(paid, eth), makerETH + toMaker.shares);
  assert.equal(await balance(paid, usdc), initial.makerUSDC - toTaker.shares);
  assert.equal(await balance(received, eth), initial.takerETH - toMaker.shares);
  assert.equal(
    await balance(received, usdc),
    initial.takerUSDC + toTaker.shares,
  );
}
