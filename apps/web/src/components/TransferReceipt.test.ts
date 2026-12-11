import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TransferReceipt } from "./TransferReceipt";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../files";
import { upsertContact } from "../contacts";

const chainId = 11155111;
const address = paymentAddress({
  spendKeyHash: 123n,
  viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
});
const damaged = address.slice(0, -2);
const render = (recipient: string) =>
  renderToStaticMarkup(
    createElement(TransferReceipt, {
      receipt: { recipient, amount: 1_500_000n, token: "USDC" },
      chainId,
      contacts: upsertContact([], address, chainId, "Alex", 1),
      onSave: vi.fn(),
    }),
  );

it("names a saved contact for a valid recipient", () => {
  const html = render(address);
  expect(html).toContain("<strong>Alex</strong>");
  expect(html).toContain("Edit contact · Alex");
});

it("renders an invalid stored recipient as text without offering to save it", () => {
  for (const recipient of [damaged, "not an address"]) {
    const html = render(recipient);
    expect(html).toContain("1.5");
    expect(html).toContain(recipient.replaceAll("&", "&amp;"));
    expect(html).toContain("cannot be saved as a contact");
    expect(html).not.toContain("Alex");
    expect(html).not.toContain("Add address to contacts");
  }
});
