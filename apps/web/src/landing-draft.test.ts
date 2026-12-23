import { describe, expect, it } from "vitest";
import { VECTOR_ADDRESS } from "../test-support/payment-recipient";
import { actionIntentHash } from "../../shared/action-intent";
import { landingDraftStep, readLandingDraft } from "./landing-draft";

const symbols = ["USDC", "USDT", "WETH", "DAI", "WBTC"] as const;
const read = (hash: string) => readLandingDraft(hash, symbols);
const recipient = VECTOR_ADDRESS;

describe("readLandingDraft", () => {
  it("reads each landing card form", () => {
    expect(
      read(
        actionIntentHash({ action: "deposit", asset: "USDC", amount: "25" }),
      ),
    ).toEqual({ action: "deposit", asset: "USDC", amount: "25" });
    expect(
      read(
        actionIntentHash({
          action: "send",
          asset: "DAI",
          amount: "1.5",
          recipient,
        }),
      ),
    ).toEqual({ action: "send", asset: "DAI", amount: "1.5", recipient });
    expect(
      read(
        actionIntentHash({
          action: "swap",
          asset: "USDC",
          amount: "500",
          destination: "WBTC",
        }),
      ),
    ).toEqual({
      action: "swap",
      asset: "USDC",
      amount: "500",
      destination: "WBTC",
    });
  });

  it("fills only what the draft holds", () => {
    // A withdrawal's destination never comes from a link.
    expect(
      read(
        actionIntentHash({
          action: "withdraw",
          asset: "USDC",
          amount: "5",
          recipient: "0x" + "12".repeat(20),
        }),
      ),
    ).toEqual({ action: "withdraw", asset: "USDC", amount: "5" });
    // A swap with no destination, or one this network lacks, picks another asset.
    expect(
      readLandingDraft(
        actionIntentHash({
          action: "swap",
          asset: "USDC",
          amount: "1",
          destination: "WBTC",
        }),
        ["USDC", "WETH"],
      ),
    ).toMatchObject({ destination: "WETH" });
  });

  it("defaults a missing buy asset to the other dollar token when listed", () => {
    const hash = actionIntentHash({
      action: "swap",
      asset: "USDC",
      amount: "1",
    });
    expect(readLandingDraft(hash, ["ETH", "USDC", "USDT"])).toMatchObject({
      destination: "USDT",
    });
    expect(readLandingDraft(hash, ["USDC"])).toBeUndefined();
  });

  it("ignores invalid drafts and assets this network does not offer", () => {
    for (const hash of [
      "",
      "#swap",
      "#receive=private-payment",
      "#request=%7B%7D",
      "#action=action=execute&asset=USDC&amount=1",
      "#action=action=deposit&asset=USDC&amount=-1",
      "#margin?asset=WETH&side=long&leverage=NaN",
      actionIntentHash({ action: "deposit", asset: "wstETH", amount: "1" }),
      actionIntentHash({
        action: "send",
        asset: "USDC",
        amount: "1",
        recipient: "https://example.com",
      }),
    ])
      expect(read(hash)).toBeUndefined();
  });
});

describe("landingDraftStep", () => {
  const locked = {
    needsAccount: true,
    busy: false,
    ready: false,
    opened: false,
    access: "locked" as const,
    prompted: false,
    panelOpen: false,
  };

  it("unlocks first, then fills the form once the account has synced", () => {
    expect(landingDraftStep(locked)).toBe("unlock");
    expect(
      landingDraftStep({ ...locked, prompted: true, panelOpen: true }),
    ).toBe("wait");
    const opened = { ...locked, prompted: true, opened: true };
    expect(landingDraftStep({ ...opened, busy: true })).toBe("wait");
    expect(landingDraftStep({ ...opened, ready: true })).toBe("apply");
  });

  it("never interrupts account setup and drops a draft whose step was closed", () => {
    // Created, still saving the recovery file: the setup keeps the dock.
    expect(
      landingDraftStep({
        ...locked,
        access: "ready",
        opened: true,
        ready: true,
        prompted: true,
        panelOpen: true,
      }),
    ).toBe("wait");
    expect(landingDraftStep({ ...locked, access: "closed" })).toBe("unlock");
    expect(
      landingDraftStep({ ...locked, access: "closed", prompted: true }),
    ).toBe("drop");
  });

  it("waits while the account opens or shows an access notice", () => {
    expect(
      landingDraftStep({ ...locked, access: "opening-local", busy: true }),
    ).toBe("wait");
    for (const access of ["storage-error", "in-use-elsewhere"] as const)
      expect(landingDraftStep({ ...locked, access })).toBe("wait");
    // Opened, but its sync failed: no form fills from a stale balance.
    expect(landingDraftStep({ ...locked, access: "ready", opened: true })).toBe(
      "wait",
    );
  });

  it("fills a ticket that needs no account at once", () => {
    expect(
      landingDraftStep({ ...locked, access: "closed", needsAccount: false }),
    ).toBe("apply");
  });
});
