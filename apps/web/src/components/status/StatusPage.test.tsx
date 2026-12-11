import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AddressLink, explorerAddressUrl } from "./StatusPage";

const address = "0x1234567890abcdef1234567890ABCDEF12345678";

describe("status page addresses", () => {
  it("open on Etherscan for mainnet and Sepolia Etherscan otherwise", () => {
    expect(explorerAddressUrl(1, address)).toBe(
      `https://etherscan.io/address/${address}`,
    );
    expect(explorerAddressUrl(11155111, address)).toBe(
      `https://sepolia.etherscan.io/address/${address}`,
    );
  });

  it("show the short address as a link in a new tab, with the full one on hover", () => {
    const html = renderToStaticMarkup(
      <AddressLink chainId={1} address={address} />,
    );
    expect(html).toContain(`href="https://etherscan.io/address/${address}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(`title="${address}"`);
    expect(html).toContain(">0x1234…5678<svg");
  });

  it("show a dash when none is reported, and plain text for anything that isn't an address", () => {
    expect(renderToStaticMarkup(<AddressLink chainId={1} />)).toBe("—");
    expect(
      renderToStaticMarkup(
        <AddressLink chainId={1} address="not-an-address" />,
      ),
    ).toBe("not-an…ress");
  });
});
