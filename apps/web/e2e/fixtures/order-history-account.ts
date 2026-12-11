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

/** Seed the encrypted wallet as it looks after placing three limit orders. */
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
    cancelled.cancelled = toBeHex(501, 32);
    state.intents = [cancelled, make(2, now - 60), make(3, now + 600)];
    session.vault.sealWallet = state;
    await saveVault(session);
  } finally {
    account.close();
  }
}
