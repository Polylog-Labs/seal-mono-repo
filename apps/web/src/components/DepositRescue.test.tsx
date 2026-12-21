import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import mock from "../../test-support/sepolia-config.json";
import { validateConfig } from "../config";
import type { AccountVault } from "../types";
import { DepositRescue } from "./DepositRescue";

const config = validateConfig(mock);
const position = config.walletDeployment!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;

describe("deposit recovery", () => {
  it("asks where the funds arrived and says which addresses another network can recover", () => {
    const html = renderToStaticMarkup(
      <DepositRescue
        config={config}
        vault={{} as AccountVault}
        position={position}
      />,
    );
    expect(html).toContain("Network where it arrived");
    expect(html).toMatch(
      new RegExp(
        `<option value="home" selected="">${config.chainName}, where this address was issued</option>`,
      ),
    );
    expect(html).toContain(
      '<option value="wallet">Another network: the one your wallet is on</option>',
    );
    expect(html).toContain(
      "On another network, only addresses from the newer deposit-address contract can be recovered. Funds sent on another network to an address from an older contract can’t be recovered on-chain there.",
    );
    expect(html).toContain("Review recovery");
  });
});
