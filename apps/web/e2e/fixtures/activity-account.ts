import { fixtureNotes } from "./native-notes";
import { paymentRecipient } from "../../test-support/payment-recipient";
import { inFlightRecord } from "../../test-support/pool-state";
import { paymentAddress } from "../../src/files";
import { saveVault } from "../../src/storage";
import type { Config } from "../../src/types";
import { accountAccessFixture } from "./account-access";

/**
 * Runs in the page (served by Vite): a private account, made through the real setup code, that
 * sent one reclaimable transfer. Its vault keeps the transfer in its activity, and its position
 * wallet keeps the send's in-flight record, landed in `transaction` and inserting `payment`.
 * Serve `transaction` with `payment` as a leaf for the Activity page to know the pool's row as
 * this account's. Unlock with FIXTURE_PASSWORD.
 */
export async function activityAccountFixture(
  config: Config,
  transaction: string,
  payment: string,
) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  const session = account.session()!;
  const state = await fixtureNotes(config, session, []);
  const sentAt = Date.now() - 2 * 3_600_000;
  const recipient = paymentAddress({
    ...paymentRecipient(),
  });
  session.vault.activity.unshift({
    id: transaction,
    kind: "send",
    token: "USDC",
    amount: "25000000",
    detail: "25 USDC",
    timestamp: sentAt,
    txHash: transaction,
    recipient,
  });
  state.inFlight.push({
    ...inFlightRecord(0x5e, "mined"),
    transactionHash: transaction,
    commitments: [payment],
  });
  await saveVault(session);
  account.close();
  return recipient;
}
