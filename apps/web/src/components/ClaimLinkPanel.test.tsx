import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ClaimLinkPanel } from "./ClaimLinkPanel";

// The dialog renders through a portal; its contents are what matter here.
vi.mock("./Modal", () => ({
  Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const noop = () => {};
const panel = (change: Partial<Parameters<typeof ClaimLinkPanel>[0]>) =>
  renderToStaticMarkup(
    <ClaimLinkPanel
      amount="25 USDC"
      expired={false}
      hasAccount
      accountOpen
      busy={false}
      needsWallet={false}
      claim={noop}
      createAccount={noop}
      openAccount={noop}
      close={noop}
      {...change}
    />,
  );
const claimButton = (html: string) =>
  /<button class="button primary full-width"( disabled="")?>/.exec(html);

describe("ClaimLinkPanel", () => {
  it("claims at once when the account is idle", () => {
    const html = panel({});
    expect(claimButton(html)?.[1]).toBeUndefined();
    expect(html).toContain("Claim to my balance");
    expect(html).not.toContain("still syncing");
  });

  it("stays pressable while the account syncs, and says the claim will wait", () => {
    const html = panel({ busy: true, syncing: true });
    expect(claimButton(html)?.[1]).toBeUndefined();
    expect(html).toContain("Press Claim now and it starts as soon as");
  });

  it("shows a queued claim as waiting, not as a dead button", () => {
    const html = panel({ busy: true, syncing: true, queued: true });
    expect(claimButton(html)?.[1]).toBe(' disabled=""');
    expect(html).toContain("Claiming after your account syncs");
    expect(html).toContain("starts by itself");
  });

  it("is blocked, with a reason, while money moves", () => {
    const html = panel({ busy: true });
    expect(claimButton(html)?.[1]).toBe(' disabled=""');
    expect(html).toContain("Another action is finishing");
  });
});
