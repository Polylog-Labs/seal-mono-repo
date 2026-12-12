import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../files";
import type { OrderExpiry } from "./OrderExpiryField";
import {
  DEFAULT_SEND_KIND,
  SendOptions,
  sendMethod,
  takesDirect,
} from "./SendOptions";
import {
  SealAddressChip,
  addressName,
  sealFingerprint,
} from "./SealAddressChip";

const keys = {
  spendKeyHash: 123n,
  viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
};
const direct = paymentAddress(keys);
// The same address as pasted from a message that wrapped it.
const another = `${direct.slice(0, 900)}\n${direct.slice(900)}`;
const render = (
  mode: "address" | "link",
  recipient: string,
  kind: "refundable" | "direct" = "refundable",
  linkExpiry: OrderExpiry = { amount: "7", unit: "Days" },
) =>
  renderToStaticMarkup(
    <SendOptions
      mode={mode}
      recipient={recipient}
      kind={kind}
      setKind={() => {}}
      linkExpiry={linkExpiry}
      setLinkExpiry={() => {}}
      symbol="USDC"
    />,
  );

it("sends to any SEAL address the way the sender chose, reclaimable unless they pick direct", () => {
  expect(DEFAULT_SEND_KIND).toBe("refundable");
  expect(takesDirect(direct)).toBe(true);
  expect(takesDirect(`0x${"ab".repeat(1248)}`)).toBe(false);
  expect(sendMethod("address", "direct", direct)).toBe("direct");
  expect(sendMethod("address", "refundable", direct)).toBe("refundable");
  expect(sendMethod("address", "direct", "SEAL_typo")).toBe("refundable");
  expect(sendMethod("link", "direct", direct)).toBe("link");
  const choice = render("address", direct, "direct");
  expect(choice).toContain("How it arrives");
  expect(choice).toContain("Reclaimable");
  expect(choice).toMatch(/checked="" value="direct"|value="direct" checked=""/);
  expect(render("address", "")).toBe("");
  expect(render("link", "")).toContain("Link works for");
  expect(render("link", "", "direct", {amount:"1", unit:"Minutes"})).toContain("at least 1 hour");
});

describe("addresses shown as people", () => {
  it("recognizes the same owner in a wrapped paste of their address", () => {
    expect(sealFingerprint(another)).toBe(sealFingerprint(direct));
    expect(sealFingerprint(another)).toMatch(/^[0-9a-f]{4}…[0-9a-f]{4}$/);
    expect(addressName(direct, [{ name: "Bob", address: another }])).toBe(
      "Bob",
    );
    expect(addressName(direct, [])).toBeUndefined();
    const chip = renderToStaticMarkup(<SealAddressChip address={direct} />);
    expect(chip).toContain("Private SEAL address");
    expect(chip).toContain("address-avatar-lock");
    // The full string is only in the hover title, never in the text.
    expect(chip.replace(/<[^>]*>/g, "")).not.toContain("seal_");
    expect(chip).toContain(`title="${direct.replaceAll("&", "&amp;")}"`);
    const named = renderToStaticMarkup(
      <SealAddressChip address={direct} name="Bob" />,
    );
    expect(named).toContain("Bob");
    const wallet = renderToStaticMarkup(
      <SealAddressChip address={`0x${"ab".repeat(20)}`} />,
    );
    expect(wallet).toContain("Public address");
    expect(wallet).not.toContain("address-avatar-lock");
  });
});
