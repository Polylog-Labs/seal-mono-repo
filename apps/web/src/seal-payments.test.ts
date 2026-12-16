import { describe, expect, it } from "vitest";
import { positionId, type PositionPaymentFile } from "@seal-pool/sdk/stark";
import { ZeroAddress } from "ethers";
import {
  decodePaymentLink,
  encodePaymentLink,
  paymentFileText,
  paymentLinkFragment,
  paymentLinkUrl,
  readPaymentFile,
  readPaymentLinkHash,
  readPaymentText,
} from "./seal-payments";
import { UNSUPPORTED_FILE, UNSUPPORTED_LINK } from "./seal-errors";
import { encodeLinkBytes } from "./payment-link-wire";
import { readTransferLink } from "./transfer-link";
import { paymentFileDownload } from "./payment-share";
import { conversionTarget, sharesFor } from "./seal-model";

const link: PositionPaymentFile = {
  format: "seal-payment",
  stack: "hash-based",
  chainId: 31337,
  pool: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  kind: "link",
  position: positionId(ZeroAddress, "idle"),
  shares: "250000000000000000",
  commitment: `0x${"ab".repeat(32)}`,
  pending: {
    recipientPk: `0x${"11".repeat(32)}`,
    refundPk: `0x${"22".repeat(32)}`,
    rho: [1, 2, 3, 4, 5, 6, 2_130_706_432],
  },
  linkSk: [7, 8, 9, 10, 11, 12, 13, 14],
};

describe("hash-based payment links", () => {
  it("round-trips a link's payment file through the fragment", () => {
    const expiresAt = 1_900_000_000_000;
    const code = encodePaymentLink(link, expiresAt);
    expect(code.length).toBeLessThan(400);
    expect(decodePaymentLink(code)).toEqual({ file: link, expiresAt });
    const url = paymentLinkUrl(link, expiresAt, "http://127.0.0.1:5173/notes");
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:5173\/#claim=/);
    expect(readPaymentLinkHash(new URL(url).hash)).toEqual({
      file: link,
      expiresAt,
    });
    expect(readPaymentText(url)).toEqual({ file: link, expiresAt });
  });

  it("binds imported links to the pool, chain and expiry and exports a readable transfer file", () => {
    const url = paymentLinkUrl(link, Date.now() + 60_000, "https://seal.test/");
    expect(readPaymentFile(readTransferLink(url, link)!)).toEqual(link);
    expect(() => readTransferLink(url, { ...link, chainId: 1 })).toThrow(
      "different pool",
    );
    expect(() => readTransferLink(url, { ...link, pool: ZeroAddress })).toThrow(
      "different pool",
    );
    expect(() =>
      readTransferLink(
        paymentLinkUrl(link, Date.now() - 1000, "https://seal.test/"),
        link,
      ),
    ).toThrow("expired");
    expect(paymentFileDownload(link).name).toMatch(/\.json$/);
    expect(readPaymentFile(paymentFileDownload(link, "Payment").text)).toEqual(
      link,
    );
  });

  it("round-trips a payment to an address and a direct payment as `#payment=` links", () => {
    const pending: PositionPaymentFile = {
      ...link,
      kind: "pending",
      linkSk: undefined,
    };
    delete pending.linkSk;
    const url = paymentLinkUrl(pending, undefined, "http://127.0.0.1:5173/");
    expect(url).toMatch(/#payment=/);
    expect(readPaymentText(url)).toEqual({ file: pending });
    const direct: PositionPaymentFile = {
      format: "seal-payment",
      stack: "hash-based",
      chainId: 31337,
      pool: link.pool,
      kind: "direct",
      position: link.position,
      shares: link.shares,
      commitment: link.commitment,
      precommitment: `0x${"33".repeat(32)}`,
      blind: [1, 2, 3, 4, 5, 6, 0x7f000000],
    };
    expect(
      readPaymentText(paymentLinkUrl(direct, undefined, "http://x.test/")),
    ).toEqual({ file: direct });
    for (const payment of [pending, direct]) {
      const download = paymentFileDownload(payment);
      expect(download.name).toMatch(
        /^seal-transfer-Payment-[A-Za-z]{3}-\d{1,2}-\d{4}\.sealpayment$/,
      );
      expect(readPaymentFile(download.text)).toEqual(payment);
      expect(download.text).not.toContain("linkSk");
    }
    // A direct payment's code without its blind is not sent.
    expect(() =>
      paymentLinkUrl(
        { ...direct, blind: undefined },
        undefined,
        "http://x.test/",
      ),
    ).toThrow(/no precommitment/);
    // A link's fragment never carries another kind.
    expect(() =>
      readPaymentLinkHash(
        `#claim=${new URL(paymentLinkUrl(direct, undefined, "http://x.test/")).hash.slice(9)}`,
      ),
    ).toThrow(/incomplete or damaged/);
  });

  it("reads a pasted link as its fragment: any origin, whitespace, the fragment or the bare code", () => {
    const expiresAt = 1_900_000_000_000;
    const code = encodePaymentLink(link, expiresAt);
    const { linkSk: _, ...rest } = link;
    const pending: PositionPaymentFile = { ...rest, kind: "pending" };
    const paid = encodePaymentLink(pending);
    for (const origin of [
      "https://app.sealpool.app/",
      "https://seal-git-dev.vercel.app/notes?x=1",
      "http://localhost:5199/",
    ]) {
      const url = paymentLinkUrl(link, expiresAt, origin);
      expect(paymentLinkFragment(url)).toBe(`#claim=${code}`);
      // A chat's line breaks, inside the link too.
      expect(
        readPaymentText(`\n\t ${url.slice(0, 50)}\n${url.slice(50)} \n`),
      ).toEqual({ file: link, expiresAt });
      expect(
        readPaymentText(paymentLinkUrl(pending, undefined, origin)),
      ).toEqual({ file: pending });
    }
    expect(paymentLinkFragment(` #claim=${code}\n`)).toBe(`#claim=${code}`);
    expect(paymentLinkFragment(`#payment=${paid}`)).toBe(`#payment=${paid}`);
    // The bare code: its first byte names its fragment.
    expect(paymentLinkFragment(` ${code}\n`)).toBe(`#claim=${code}`);
    expect(paymentLinkFragment(paid)).toBe(`#payment=${paid}`);
    expect(readPaymentText(paid)).toEqual({ file: pending });
    // A payment file's JSON, other fragments and words are no link.
    expect(paymentLinkFragment(paymentFileText(link))).toBeNull();
    expect(
      paymentLinkFragment("https://app.sealpool.app/#send=SEAL_x"),
    ).toBeNull();
    expect(paymentLinkFragment("hello")).toBeNull();
    expect(paymentLinkFragment("A".repeat(80))).toBeNull();
    expect(() => readPaymentText("hello")).toThrow(/isn’t a SEAL payment/);
    // A damaged link is named as one.
    expect(() => readPaymentText(code.slice(0, 120))).toThrow(
      /incomplete or damaged/,
    );
    expect(() => readPaymentText(`#payment=${code}`)).toThrow(
      /incomplete or damaged/,
    );
    // Another network's or pool's link, however pasted, is refused.
    expect(() =>
      readTransferLink(` ${code} `, { ...link, chainId: 1 }),
    ).toThrow("different pool");
  });

  it("every link the app builds has its version's fixed size and reads back", () => {
    // ~1,000 USDT in Sepolia's USDT Aave position, as each builder hands it in: the receipt's
    // file (`sent.file`), and the saved copy Transfers' Copy link and the undelivered row build
    // from, which went through the account file's JSON.
    const position =
      "0x000000000000000000000001aa8e23fb1079ea71e0a56f48a2aa51851d8433d0";
    const base = {
      format: "seal-payment",
      stack: "hash-based",
      chainId: 11155111,
      pool: "0xbcEFEEDcb823657253869351ce5D1aA89B31FA8a",
      position,
      shares: "999965602582075000",
      commitment: `0x${"07".repeat(32)}`,
    } as const;
    const pending = {
      recipientPk: `0x${"11".repeat(32)}`,
      refundPk: `0x${"22".repeat(32)}`,
      rho: [1, 2, 3, 4, 5, 6, 0x7f000000],
    };
    const expiresAt = 1_900_000_000_000;
    const cases: [PositionPaymentFile, number, number?][] = [
      [
        {
          ...base,
          kind: "direct",
          precommitment: `0x${"33".repeat(32)}`,
          blind: [7, 6, 5, 4, 3, 2, 0x7f000000],
        },
        169,
      ],
      [{ ...base, kind: "pending", pending }, 201],
      [
        { ...base, kind: "link", pending, linkSk: [1, 2, 3, 4, 5, 6, 7, 8] },
        241,
        expiresAt,
      ],
    ];
    for (const [file, bytes, expires] of cases)
      for (const saved of [file, JSON.parse(paymentFileText(file))]) {
        const url = paymentLinkUrl(saved, expires, "https://app.sealpool.app/");
        expect(
          paymentLinkUrl(saved, expires, "tauri://localhost/#private"),
        ).toBe(url);
        expect(paymentLinkUrl(saved, expires, "https://mirror.example/")).toBe(
          "https://mirror.example/" + new URL(url).hash,
        );
        const hash = new URL(url).hash;
        const code = hash.slice(hash.indexOf("=") + 1);
        expect(code.length).toBe(Math.ceil((bytes * 4) / 3));
        expect(readPaymentLinkHash(hash)).toEqual(
          expires ? { file, expiresAt: expires } : { file },
        );
      }
    // Two letters more, as a hand-copied code can gain, and it no longer reads.
    const direct = encodePaymentLink(cases[0][0]);
    expect(() =>
      readPaymentLinkHash(`#payment=${direct.replace("AAAA", "AAAAAA")}`),
    ).toThrow(/incomplete or damaged/);
  });

  it("rejects an unknown link discriminator", () => {
    const code = encodeLinkBytes([Uint8Array.of(255), new Uint8Array(60)]);
    expect(() => readPaymentLinkHash(`#payment=${code}`)).toThrow(
      UNSUPPORTED_LINK,
    );
    expect(() => decodePaymentLink(code)).toThrow(UNSUPPORTED_LINK);
  });

  it("refuses a damaged link", () => {
    const code = encodePaymentLink(link);
    expect(() => decodePaymentLink(code.slice(0, 40))).toThrow(
      /incomplete or damaged/,
    );
  });

  it("a link needs its key, a payment to an address its opening", () => {
    expect(() => encodePaymentLink({ ...link, linkSk: undefined })).toThrow();
    expect(() =>
      encodePaymentLink({ ...link, kind: "pending", pending: undefined }),
    ).toThrow();
  });
});

describe("hash-based payment files", () => {
  it("reads its own files back", () => {
    const file = { ...link, kind: "pending" as const, linkSk: undefined };
    expect(readPaymentFile(paymentFileText(file))).toEqual(
      JSON.parse(JSON.stringify(file)),
    );
  });

  it("rejects unknown file formats", () => {
    expect(() =>
      readPaymentFile(JSON.stringify({ format: "unknown" })),
    ).toThrow(UNSUPPORTED_FILE);
    expect(() => readPaymentFile("not json")).toThrow(/isn’t a SEAL payment/);
  });
});

describe("amounts", () => {
  const position = {
    id: positionId(ZeroAddress, "idle"),
    token: ZeroAddress,
    mode: "idle" as const,
    symbol: "ETH",
    decimals: 18,
  };
  it("rounds the shares of an amount up, and takes all for the whole balance", () => {
    const balance = { position, shares: 1000n, assets: 1003n, notes: 2 };
    expect(sharesFor(balance, 1003n)).toBe(1000n);
    expect(sharesFor(balance, 500n)).toBe(499n);
    expect(() => sharesFor(balance, 1004n)).toThrow(/too low/);
  });
  it("finds the same token's other position", () => {
    const aave = {
      ...position,
      id: positionId(ZeroAddress, "aave"),
      mode: "aave" as const,
    };
    expect(conversionTarget([position, aave], position.id)).toBe(aave);
    expect(conversionTarget([position], position.id)).toBeUndefined();
  });
});
