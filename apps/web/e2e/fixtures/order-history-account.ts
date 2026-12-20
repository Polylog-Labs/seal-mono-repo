import {
  emptyPositionWalletState,
  intentHash,
  type IntentTerms,
} from "@seal-pool/sdk/stark";
import { toBeHex } from "ethers";
import { saveVault } from "../../src/storage";
import type { Config } from "../../src/types";
import { accountAccessFixture } from "./account-access";
import { orderRecord } from "./order-record";

/** Seed the encrypted wallet as it looks with more than a screenful of open orders and two past orders. */
export async function orderHistoryAccountFixture(config: Config, now: number) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  try {
    const session = account.session()!;
    const pool = config.sealPool!;
    const idle = (symbol: string) =>
      pool.positions.find((p) => p.symbol === symbol && p.mode === "idle")!;
    const make = (index: number, expiry: number) => {
      const terms: IntentTerms = {
        nonce: toBeHex(index, 32),
        sellPosition: idle("USDC").id,
        sellShares: 500_000000n,
        buyPosition: idle("USDT").id,
        startAmount: 490_000000n,
        endAmount: 490_000000n,
        auctionStart: BigInt(now - 3600),
        auctionEnd: BigInt(now - 3600),
        expiresAt: BigInt(expiry),
        receivePrecommitment: toBeHex(100 + index, 32),
      };
      return orderRecord(
        config,
        intentHash(BigInt(config.chainId), pool.intentAdapter!, terms),
        terms,
      );
    };
    const state = emptyPositionWalletState(BigInt(config.chainId), pool.pool);
    const cancelled = make(1, now + 600);
    cancelled.nullifiers = [toBeHex(1, 32), toBeHex(2, 32)];
    cancelled.cancelled = toBeHex(501, 32);
    state.intents = [
      cancelled,
      make(2, now - 60),
      ...Array.from({ length: 7 }, (_, index) =>
        make(index + 3, now + 600 + index),
      ),
    ];
    session.vault.sealWallet = state;
    await saveVault(session);
    return {
      nullifiers: cancelled.nullifiers,
      transactionHash: cancelled.cancelled,
    };
  } finally {
    account.close();
  }
}
