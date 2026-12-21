import {
  emptyPositionWalletState,
  type IntentTerms,
} from "@seal-pool/sdk/stark";
import { toBeHex } from "ethers";
import { orderRecord } from "./order-record";
import { loadHelpers } from "../../src/stark-prover";
import { vaultWords, saveVault } from "../../src/storage";
import type { Activity, Config } from "../../src/types";
import { accountAccessFixture } from "./account-access";

/** One of the fixture's orders: what it sells and its floor, as the spec gives them. */
export interface SwapOrderFixture {
  id: string;
  sellPosition: string;
  sellShares: string;
  buyPosition: string;
  startAmount: string;
  endAmount: string;
  /** Unix seconds. */
  auctionStart: number;
  expiresAt: number;
}

/**
 * Runs in the page (served by Vite): a private account, made through the real setup code, that
 * placed two market swaps. Each is a published intent with a stand-in proof no node checks (it
 * holds no note, so nothing is reserved), and each left the record the app saves when a swap is
 * confirmed:
 * The filled swap and open auction each reference their published intent.
 * Unlock with FIXTURE_PASSWORD.
 */
export async function swapActivityAccountFixture(
  config: Config,
  filled: SwapOrderFixture & {
    sold: { token: string; amount: string; detail: string };
    buys: string;
  },
  open: SwapOrderFixture & {
    sold: { token: string; amount: string; detail: string };
    buys: string;
  },
  bought: string,
) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  const session = account.session()!;
  const terms = (order: SwapOrderFixture, n: number): IntentTerms => ({
    nonce: "0x" + n.toString(16).padStart(2, "0").repeat(32),
    sellPosition: order.sellPosition,
    sellShares: BigInt(order.sellShares),
    buyPosition: order.buyPosition,
    startAmount: BigInt(order.startAmount),
    endAmount: BigInt(order.endAmount),
    auctionStart: BigInt(order.auctionStart),
    auctionEnd: BigInt(order.auctionStart + 60),
    expiresAt: BigInt(order.expiresAt),
    receivePrecommitment: toBeHex(100 + n, 32),
  });
  const record = (order: SwapOrderFixture, n: number) => {
    const t = terms(order, n);
    return orderRecord(config, order.id, t);
  };
  const swap = (
    order: { sold: { token: string; amount: string; detail: string } },
    id: string,
    timestamp: number,
    extra: Partial<Activity> = {},
  ): Activity => ({
    id,
    kind: "swap",
    token: order.sold.token as Activity["token"],
    amount: order.sold.amount,
    detail: order.sold.detail,
    timestamp,
    txHash: "",
    ...extra,
  });
  session.vault.activity.unshift(
    // Saved once the order was published: a little after its proof started the auction clock.
    swap(filled, crypto.randomUUID(), (filled.auctionStart + 25) * 1000, {
      intent: filled.id,
      swapTo: filled.buys as Activity["token"],
    }),
    swap(open, crypto.randomUUID(), (open.auctionStart + 25) * 1000, {
      intent: open.id,
      swapTo: open.buys as Activity["token"],
    }),
  );
  // This fixture has no action proof. Use a recoverable deposit for the fill
  // so sync finds the credit without also recording a direct payment.
  const chainId = BigInt(config.chainId);
  const state = emptyPositionWalletState(chainId, config.pool);
  const helpers = await loadHelpers();
  const { pre, depositHint } = helpers.depositNote(
    vaultWords(session.vault),
    chainId,
    config.pool,
  );
  if (!pre || !depositHint) throw new Error("Missing swap credit details");
  const filledTerms = { ...terms(filled, 1), receivePrecommitment: pre };
  const sold = orderRecord(config, filled.id, filledTerms);
  sold.nullifiers = [toBeHex(1, 32)];
  state.intents = [sold, record(open, 2)];
  session.vault.sealWallet = state;
  await saveVault(session);
  account.close();
  return {
    commitment: helpers.noteCommitment(filled.buyPosition, bought, pre),
    depositHint,
  };
}
