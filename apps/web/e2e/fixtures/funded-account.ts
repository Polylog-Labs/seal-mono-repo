import { orderRecord } from "./order-record";
import { toBeHex } from "ethers";
import { fixtureNotes } from "./native-notes";
import { saveVault, vaultWords } from "../../src/storage";
import { loadHelpers } from "../../src/stark-prover";
import { paymentFileDownload } from "../../src/payment-share";
import type { Config, Session } from "../../src/types";
import { accountAccessFixture } from "./account-access";

/** A published limit order the account holds, open for an hour: what it sells and receives. */
export interface OpenOrderFixture {
  buyPosition: string;
  sellShares: string;
  receive: string;
}

/**
 * Runs in the page (served by Vite): a private account, made through the real setup code, whose
 * saved position state holds one note of `shares` in `position`. The pool must serve the note's
 * commitment as a leaf for a sync to find it spendable. Unlock with FIXTURE_PASSWORD. With
 * `recoveryChecked`, its recovery file counts as saved and checked, so it may deposit more. With
 * `order`, it also holds one published limit order selling `position` that reads as open: it
 * holds no note (so the whole balance stays free) and its proof is a stand-in no node checks.
 */
export async function fundedAccountFixture(
  config: Config,
  position: string,
  shares: string,
  recoveryChecked = false,
  order?: OpenOrderFixture,
) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  const session = account.session()!;
  try {
    if (recoveryChecked) session.vault.recoveryVerifiedAt = Date.now();
    return await fundFixtureSession(config, session, position, shares, order);
  } finally {
    account.close();
  }
}

/** Serve the note on chain, but leave the recipient's vault empty. Only opening the
 * attachment can provide the blind and teach the test account about this payment. */
export async function paymentDocumentFixture(
  config: Config,
  position: string,
  shares: string,
) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  const session = account.session()!;
  try {
    session.vault.recoveryVerifiedAt = Date.now();
    await saveVault(session);
    const helpers = await loadHelpers();
    const blind = [8, 6, 1, 2, 3, 4, 5];
    const precommitment = helpers.precommitment(
      helpers.accountPk(vaultWords(session.vault)),
      blind,
    );
    const commitment = helpers.noteCommitment(position, shares, precommitment);
    const attachment = paymentFileDownload({
      format: "seal-payment",
      stack: "hash-based",
      chainId: config.chainId,
      pool: config.pool,
      kind: "direct",
      position,
      shares,
      commitment,
      precommitment,
      blind,
    });
    sessionStorage.setItem("fixture-attachment", attachment.text);
    return commitment;
  } finally {
    account.close();
  }
}

/** Seed an empty test account with one note that the mock pool serves. */
export async function fundFixtureSession(
  config: Config,
  session: Session,
  position: string,
  shares: string,
  order?: OpenOrderFixture,
) {
  const state = await fixtureNotes(config, session, [{ position, shares }]);
  if (order) {
    const now = BigInt(Math.floor(Date.now() / 1000));
    state.intents.push(
      orderRecord(config, "0x" + "6f".repeat(32), {
        nonce: "0x" + "61".repeat(32),
        sellPosition: position,
        sellShares: BigInt(order.sellShares),
        buyPosition: order.buyPosition,
        startAmount: BigInt(order.receive),
        endAmount: BigInt(order.receive),
        auctionStart: now - 120n,
        auctionEnd: now - 120n,
        expiresAt: now + 3600n,
        receivePrecommitment: toBeHex(107, 32),
      }),
    );
  }
  await saveVault(session);
  // Not the zero a new account opens with: no sync has read this one's funds yet.
  localStorage.removeItem(`seal:account-rates:v1:${session.storageKey}`);
  return state.notes[0].cm;
}
