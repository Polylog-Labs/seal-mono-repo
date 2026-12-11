import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../files";
import { removeBlocker } from "../address-wallets";
import type { OwnerView } from "../seal-owners";
import { ReceiveAddresses } from "./ReceiveAddresses";

const address = (n: number) =>
  paymentAddress({
    spendKeyHash: BigInt(n),
    viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(n), "viewing"),
  });
const owner = (index: number, label: string, archived = false): OwnerView => ({
  index,
  label,
  address: address(index),
  balances: {},
  archived,
});
const render = (
  owners: OwnerView[],
  returned: { index: number; label: string }[] = [],
) =>
  renderToStaticMarkup(
    <ReceiveAddresses
      main={address(50)}
      owners={owners}
      positions={[]}
      hidden={false}
      busy={false}
      autoMove
      autoMoveAvailable
      setAutoMove={() => {}}
      move={() => {}}
      archive={async () => {}}
      restore={async () => {}}
      returned={returned}
      dismissReturned={() => {}}
    />,
  );
const text = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

describe("removing an address from the Receive list", () => {
  // The share QR links to this app.
  beforeAll(() => {
    vi.stubGlobal("window", { location: { href: "https://seal.test/" } });
    return () => vi.unstubAllGlobals();
  });
  it("offers Remove on every address but the main one", () => {
    const html = render([owner(1, "jimmy"), owner(2, "Shop")]);
    expect(html).toContain('aria-label="Remove jimmy"');
    expect(html).toContain('aria-label="Remove Shop"');
    expect(html).not.toContain('aria-label="Remove Main address"');
    expect(html).not.toContain("Removed (");
  });

  it("lists removed addresses apart, to restore, and never to share", () => {
    const html = render([owner(1, "jimmy", true), owner(2, "Shop")]);
    expect(text(html)).toContain("Removed (1)");
    expect(html).toContain('aria-label="Restore jimmy"');
    expect(html).not.toContain('aria-label="Remove jimmy"');
    expect(html).not.toContain('aria-label="Show jimmy"');
    expect(text(html)).toContain(
      "SEAL still watches these and brings one back if a payment arrives.",
    );
  });

  it("says when a payment brought a removed address back", () => {
    const html = render([owner(1, "jimmy")], [{ index: 1, label: "jimmy" }]);
    expect(text(html)).toContain(
      "A payment arrived at jimmy, which you’d removed. It’s back in your list.",
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Dismiss"');
  });

  it("keeps an address that holds money, or whose balance isn't known", () => {
    expect(removeBlocker(owner(1, "jimmy"))).toBeUndefined();
    expect(
      removeBlocker({
        ...owner(1, "jimmy"),
        balances: { "0x1": { shares: 1n, assets: 1n } },
      }),
    ).toBe("jimmy still holds money. Move it to your main balance first.");
    expect(
      removeBlocker({
        ...owner(1, "jimmy"),
        balances: { "0x1": { shares: 0n, assets: 0n } },
      }),
    ).toBeUndefined();
    expect(removeBlocker({ ...owner(1, "jimmy"), error: "offline" })).toBe(
      "Its balance isn’t known yet. Try again after it syncs.",
    );
    expect(removeBlocker(undefined)).toBe(
      "Its balance isn’t known yet. Try again after it syncs.",
    );
  });
});
