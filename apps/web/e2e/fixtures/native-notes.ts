import { emptyPositionWalletState } from "@seal-pool/sdk/stark";
import { loadHelpers } from "../../src/stark-prover";
import { vaultWords } from "../../src/storage";
import type { Config, Session } from "../../src/types";

/**
 * The account's notes, each `shares` of `position`; one `received` is a reclaimable payment to
 * this account waiting to be claimed (its sender's key a stand-in).
 */
export async function fixtureNotes(
  config: Config,
  session: Session,
  holdings: readonly { position: string; shares: string; received?: boolean }[],
) {
  const helpers = await loadHelpers();
  const pk = helpers.accountPk(vaultWords(session.vault));
  const state = emptyPositionWalletState(BigInt(config.chainId), config.pool);
  state.notes = holdings.map(({ position, shares, received }, index) => {
    if (received) {
      const pending = {
        recipientPk: pk,
        refundPk: helpers.accountPk(
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
        ),
        rho: [9, 8, 7, 6, 5, 4, index + 1],
      };
      const cm = helpers.noteCommitment(
        position,
        shares,
        helpers.pendPre(pending.recipientPk, pending.refundPk, pending.rho),
      );
      return { cm, position, shares, pending, source: "received" as const };
    }
    const blind = [1, 2, 3, 4, 5, 6, index + 1];
    const cm = helpers.noteCommitment(
      position,
      shares,
      helpers.precommitment(pk, blind),
    );
    return { cm, position, shares, blind, source: "direct" as const };
  });
  session.vault.sealWallet = state;
  return state;
}
