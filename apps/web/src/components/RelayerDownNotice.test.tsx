import { describe, expect, it } from "vitest";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "ethers";
import sepolia from "../../test-support/sepolia-config.json";
import { validateConfig } from "../config";
import {
  errorText,
  RELAYER_UNREACHABLE,
  RelayerUnreachableError,
} from "../errors";
import { RelayerAvailabilityContext } from "./RelayerStatus";
import { RelayerDownNotice } from "./RelayerDownNotice";
import { PositionFundsEntry } from "./PositionFundsEntry";
import type { RelayerStatus } from "../relayer-availability";

const config = validateConfig(sepolia);
const position = config.walletDeployment!.positions[0];

function withRelayer(
  status: RelayerStatus,
  children: ReactNode,
  configured = true,
) {
  return renderToStaticMarkup(
    <RelayerAvailabilityContext.Provider
      value={{ status, configured, retry: () => {} }}
    >
      {children}
    </RelayerAvailabilityContext.Provider>,
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ");

describe("the relayer can't be reached", () => {
  it("says so, and offers a wallet or waiting for the relayer", () => {
    const html = withRelayer(
      "Offline",
      <RelayerDownNotice connect={() => {}} />,
    );
    expect(html).toContain("The relayer is temporarily down");
    expect(html).toContain(RELAYER_UNREACHABLE);
    expect(text(html)).toMatch(/Connect wallet/);
    expect(text(html)).toMatch(/Try again/);
    expect(html).not.toContain("!");
  });

  it("leaves the wallet button to the panel when it has one", () => {
    const html = withRelayer("Offline", <RelayerDownNotice />);
    expect(text(html)).toMatch(/Try again/);
    expect(text(html)).not.toMatch(/Connect wallet/);
  });

  it("says nothing while the relayer answers, before its first check, or with none set", () => {
    for (const status of ["Reachable", "Checking", "Reload needed"] as const)
      expect(withRelayer(status, <RelayerDownNotice />)).toBe("");
    expect(withRelayer("Offline", <RelayerDownNotice />, false)).toBe("");
  });

  it("stays in a request that already failed for it, though the relayer answers again", () => {
    const html = withRelayer("Reachable", <RelayerDownNotice failed />);
    expect(html).toContain(RELAYER_UNREACHABLE);
    expect(text(html)).toMatch(/Try again/);
  });

  it("is the request panel's error, word for word", () => {
    expect(errorText(new RelayerUnreachableError())).toBe(RELAYER_UNREACHABLE);
  });

  it("shows above a send that fell back to a wallet, not when a wallet is connected", () => {
    const send = (walletAddress?: string) => (
      <PositionFundsEntry
        action="send"
        config={config}
        position={position}
        choose={() => {}}
        amount="10"
        setAmount={() => {}}
        recipient=""
        setRecipient={() => {}}
        walletAddress={walletAddress}
        submissionMethod="wallet"
        relayConfigured
        canSubmit
        chooseSubmission={() => {}}
        balance={10n ** 20n}
        shareDecimals={18}
        opened
        busy={false}
        open={() => {}}
        connect={() => {}}
        review={() => {}}
      />
    );
    const down = withRelayer("Offline", send());
    expect(down).toContain("The relayer is temporarily down");
    // Both ways on: the panel's own button connects a wallet, the notice checks again.
    expect(text(down)).toMatch(/Connect wallet/);
    expect(text(down)).toMatch(/Try again/);
    const connected = withRelayer(
      "Offline",
      send(getAddress("0x" + "ab".repeat(20))),
    );
    expect(connected).not.toContain("The relayer is temporarily down");
    expect(withRelayer("Reachable", send())).not.toContain(
      "The relayer is temporarily down",
    );
  });
});
