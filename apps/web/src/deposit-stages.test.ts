import { describe, expect, it } from "vitest";
import {
  advanceDeposit,
  depositSteps,
  walletDepositStage,
  type DepositTracker,
} from "./deposit-stages";

describe("deposit stages", () => {
  it("lists a sponsored deposit from signing to the private balance", () => {
    const tracker: DepositTracker = { kind: "sponsored", stage: "pickup" };
    const { steps, active } = depositSteps(tracker);
    expect(steps.map((step) => step.title)).toEqual([
      "Signed in your wallet",
      "Sent to the intent service",
      "Picked up by the intent service",
      "Transaction sent",
      "Confirmed on chain",
      "Private balance updated",
    ]);
    expect(active).toBe(2);
  });

  it("lists a wallet deposit, with the approval only when it needs one", () => {
    expect(
      depositSteps({ kind: "wallet", stage: "approve", approval: true }).steps,
    ).toHaveLength(4);
    const direct = depositSteps({ kind: "wallet", stage: "deposit" });
    expect(direct.steps.map((step) => step.title)).toEqual([
      "Deposit sent from your wallet",
      "Confirmed on chain",
      "Private balance updated",
    ]);
    expect(direct.active).toBe(0);
    expect(walletDepositStage("approve")).toBe("approve");
    expect(walletDepositStage("proving")).toBeUndefined();
    expect(walletDepositStage("relay")).toBeUndefined();
    expect(walletDepositStage("wallet")).toBe("deposit");
    expect(walletDepositStage("confirming")).toBe("confirm");
    expect(walletDepositStage("syncing")).toBe("balance");
  });

  it("only moves forward, and stops at a failure", () => {
    let tracker: DepositTracker = { kind: "sponsored", stage: "sign" };
    tracker = advanceDeposit(tracker, "send");
    expect(tracker.stage).toBe("send");
    // A late status read can't take it back.
    expect(advanceDeposit(tracker, "pickup").stage).toBe("send");
    // A stage the deposit doesn't have is ignored.
    expect(advanceDeposit(tracker, "approve")).toBe(tracker);
    const failed = { ...tracker, failed: true };
    expect(advanceDeposit(failed, "confirm")).toBe(failed);
    expect(depositSteps(failed).active).toBe(3);
  });
});
