import { fixtureNotes } from "./native-notes";
import { saveVault } from "../../src/storage";
import type { Config, TokenSymbol } from "../../src/types";
import { accountAccessFixture } from "./account-access";

/** A last valuation for the account file, as the page can be handed it (amounts as strings). */
export interface ValuationFixture {
  /** How long before now it was valued. */
  agoMs: number;
  totalUsd: number;
  apr: number;
  apy: number;
  dailyUsd: number;
  assets: {
    position: string;
    symbol: TokenSymbol;
    amount: string;
    usdPrice: number;
    valueUsd: number;
  }[];
}

/**
 * Runs in the page (served by Vite): a private account, made through the real setup code, whose
 * saved position state holds one note per holding (`shares` of `position`). Returns the notes'
 * commitments, in order (the pool must serve them as leaves for a sync to find them spendable:
 * `fundedSealPool` with all of them), and its recovery words. Unlock with FIXTURE_PASSWORD.
 * `deposits` go in its activity: a USDC deposit `hoursAgo`, in transaction `txHash`. With
 * `valuation`, its account file already holds a last valuation, as an earlier visit leaves it.
 */
export async function multiAssetAccountFixture(
  config: Config,
  holdings: readonly { position: string; shares: string; received?: boolean }[],
  deposits: readonly { hoursAgo: number; txHash: string }[] = [],
  valuation?: ValuationFixture,
) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  const session = account.session()!;
  for (const [i, { hoursAgo, txHash }] of deposits.entries())
    session.vault.activity.unshift({
      id: `deposit-${i}`,
      kind: "deposit",
      token: "USDC",
      amount: "1000000000",
      detail: "1,000 USDC",
      timestamp: Date.now() - hoursAgo * 3_600_000,
      txHash,
    });
  if (valuation)
    session.vault.lastValuation = {
      savedAt: Date.now() - valuation.agoMs,
      chainId: config.chainId,
      deploymentId: config.deploymentId,
      totalUsd: valuation.totalUsd,
      apr: valuation.apr,
      apy: valuation.apy,
      dailyUsd: valuation.dailyUsd,
      assets: valuation.assets.map((asset) => ({
        ...asset,
        amount: BigInt(asset.amount),
        apr: 0,
      })),
    };
  try {
    const state = await fixtureNotes(config, session, holdings);
    await saveVault(session);
    return {
      commitments: state.notes.map((note) => note.cm),
      phrase: account.phrase,
    };
  } finally {
    account.close();
  }
}
