import {
  emptyPositionWalletState,
  intentHash,
  intentToWire,
  type WireIntent,
  type IntentTerms,
} from "@seal-pool/sdk/stark";
import { toBeHex } from "ethers";
import { orderRecord } from "./order-record";
import { saveVault } from "../../src/storage";
import type { Config } from "../../src/types";
import { accountAccessFixture } from "./account-access";

/** One of the fixture's orders, as the spec and a stand-in order hub need it. */
export interface ResumeOrder {
  /** Its id in the account file. */
  id: string;
  /** The id a hub derives from its terms, which its receipt must echo. */
  hubId: string;
  wire: WireIntent;
  nonce: string;
  expiresAt: string;
}

/**
 * Runs in the page (served by Vite): a private account, made through the real setup code, with two
 * open limit orders selling idle USDC for USDT, each proved (a stand-in proof no node checks):
 * - `cutOff`: saved with its proof, but the tab closed before the order hub answered, so its
 *   record isn't marked published (as every record saved before the mark existed);
 * - `listed`: one the hub accepted (`published`).
 * Neither holds a note, so nothing is reserved. Unlock with FIXTURE_PASSWORD.
 */
export async function orderResumeAccountFixture(
  config: Config,
  /** Unix seconds: the account's "now". */
  now: number,
): Promise<{ cutOff: ResumeOrder; listed: ResumeOrder }> {
  const account = await accountAccessFixture(config);
  await account.enroll();
  const session = account.session()!;
  const pool = config.walletDeployment!;
  const position = (symbol: string) =>
    pool.positions.find((p) => p.symbol === symbol && p.mode === "idle")!;
  const usdc = position("USDC"),
    usdt = position("USDT");
  const hex = (n: number, width = 64) =>
    "0x" + n.toString(16).padStart(width, "0");
  const order = (n: number) => {
    const terms: IntentTerms = {
      nonce: hex(0x2000 + n),
      sellPosition: usdc.id,
      sellShares: BigInt(500 + n) * 10n ** 6n,
      buyPosition: usdt.id,
      startAmount: BigInt(500 + n) * 999_000n,
      endAmount: BigInt(500 + n) * 999_000n,
      auctionStart: BigInt(now - 60),
      auctionEnd: BigInt(now - 60),
      expiresAt: BigInt(now + 3600),
      receivePrecommitment: toBeHex(200 + n, 32),
    };
    const record = orderRecord(
      config,
      intentHash(BigInt(config.chainId), pool.intents!, terms),
      terms,
    );
    // The presentation fixture uses "0x", which now means the proof was discarded.
    // Both orders here still have a proof to publish to the stand-in hub.
    record.intent.proof = "0x01";
    return {
      record,
      order: {
        id: record.id,
        hubId: record.id,
        wire: intentToWire(record.intent),
        nonce: terms.nonce,
        expiresAt: terms.expiresAt.toString(),
      },
    };
  };
  const cutOff = order(0),
    listed = order(1);
  const state = emptyPositionWalletState(BigInt(config.chainId), config.pool);
  state.intents = [cutOff.record, listed.record];
  session.vault.sealWallet = state;
  await saveVault(session);
  account.close();
  return { cutOff: cutOff.order, listed: listed.order };
}
