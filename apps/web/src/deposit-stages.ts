import { en } from "../../shared/i18n/core";
import type { ReviewStep } from "./components/ReviewSteps";
import type { WalletStage } from "./action-progress";

/**
 * A deposit's progress as a list of stages, like the swap page's steps: the
 * current one runs, the earlier ones are done, and a failure marks its stage.
 */

/** A sponsored deposit, in order: `executeSponsoredDeposit` reports each one. */
export const SPONSORED_DEPOSIT_STAGES = [
  "sign",
  "submit",
  "pickup",
  "send",
  "confirm",
  "balance",
] as const;
export type SponsoredDepositStage = (typeof SPONSORED_DEPOSIT_STAGES)[number];

/** A deposit the funding wallet sends and pays gas for. */
export const WALLET_DEPOSIT_STAGES = [
  "approve",
  "deposit",
  "confirm",
  "balance",
] as const;
export type WalletDepositStage = (typeof WALLET_DEPOSIT_STAGES)[number];

export type DepositStage = SponsoredDepositStage | WalletDepositStage;

export interface DepositTracker {
  kind: "sponsored" | "wallet";
  stage: DepositStage;
  /** A wallet deposit that approves the token first. */
  approval?: boolean;
  /** The running stage failed. */
  failed?: boolean;
}

const TITLES: Record<DepositStage, string> = {
  sign: en("Signed in your wallet"),
  submit: en("Sent to the intent service"),
  pickup: en("Picked up by the intent service"),
  send: en("Transaction sent"),
  confirm: en("Confirmed on chain"),
  balance: en("Private balance updated"),
  approve: en("Token approved"),
  deposit: en("Deposit sent from your wallet"),
};

const stagesOf = (tracker: Pick<DepositTracker, "kind" | "approval">) =>
  tracker.kind === "sponsored"
    ? SPONSORED_DEPOSIT_STAGES
    : tracker.approval
      ? WALLET_DEPOSIT_STAGES
      : WALLET_DEPOSIT_STAGES.slice(1);

/** The list to show, and the index of the running (or failed) stage. */
export function depositSteps(tracker: DepositTracker): {
  steps: ReviewStep[];
  active: number;
} {
  const stages: readonly DepositStage[] = stagesOf(tracker);
  return {
    steps: stages.map((stage) => ({ title: TITLES[stage] })),
    active: Math.max(0, stages.indexOf(tracker.stage)),
  };
}

/** Moves on to `stage`, never back: a late or failed status read can't undo a stage. */
export function advanceDeposit(
  tracker: DepositTracker,
  stage: DepositStage,
): DepositTracker {
  if (tracker.failed) return tracker;
  const stages: readonly DepositStage[] = stagesOf(tracker);
  const next = stages.indexOf(stage);
  return next > stages.indexOf(tracker.stage)
    ? { ...tracker, stage: stages[next] }
    : tracker;
}

/**
 * The wallet deposit's stage for a stage `PositionWallet` reports; none for the stages of a
 * private action (a proof, the relayer).
 */
export const walletDepositStage = (
  stage: WalletStage,
): WalletDepositStage | undefined =>
  stage === "approve"
    ? "approve"
    : stage === "wallet"
      ? "deposit"
      : stage === "confirming"
        ? "confirm"
        : stage === "syncing"
          ? "balance"
          : undefined;
