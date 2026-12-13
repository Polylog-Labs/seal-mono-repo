import { describe, expect, it } from "vitest";
import { deflateSync, inflateSync } from "node:zlib";
import { Layout, inflate, pdfStreams, writePdf, type PdfImage } from "../src/pdf.js";
import { STATEMENT_STAMP } from "../src/stark/statementStamp.js";

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const attachment = { name: "a.json", type: "application/json", data: new TextEncoder().encode("{}"), description: "A", modified: 0 };

describe("compressed PDF streams", () => {
  it("counts decoded bytes and never returns a partial stream", async () => {
    const bytes = new TextEncoder().encode("private account statement");
    const data = deflateSync(bytes);
    expect(await inflate(data, bytes.length)).toEqual(bytes);
    expect(await inflate(data, bytes.length - 1)).toBeUndefined();
    expect(await inflate(data.subarray(0, data.length - 2), bytes.length)).toBeUndefined();
  });
});

describe("PDF images", () => {
  // Two pixels: navy, half transparent, then red, opaque.
  const color = Uint8Array.from([0x00, 0x1d, 0x5c, 0xff, 0x00, 0x00]);
  const alpha = Uint8Array.from([0x80, 0xff]);
  const image: PdfImage = { width: 2, height: 1, color: deflateSync(color), alpha: deflateSync(alpha) };

  it("embeds an image once with its soft mask, and draws it at an opacity on each page", () => {
    const layout = new Layout();
    layout.image(image, 10, 20, 30, 15, 0.9);
    layout.page();
    layout.image(image, 0, 0, 2, 1);
    layout.image(image, 5, 5, 2, 1);
    const pdf = writePdf(layout.pages, { info: "/Title (t)", attachment, id: "00" });
    const text = latin1(pdf);

    const images = [...pdfStreams(pdf, text)].filter((s) => s.dict.includes("/Subtype /Image"));
    expect(images).toHaveLength(2);
    const [rgb, mask] = images;
    expect(rgb.dict).toMatch(/\/Width 2 \/Height 1 \/BitsPerComponent 8 \/Filter \/FlateDecode \/ColorSpace \/DeviceRGB \/SMask (\d+) 0 R/);
    expect(mask.dict).toContain("/ColorSpace /DeviceGray");
    expect(new Uint8Array(inflateSync(rgb.data))).toEqual(color);
    expect(new Uint8Array(inflateSync(mask.data))).toEqual(alpha);
    // The soft mask is the object the image names.
    const maskId = /\/SMask (\d+) 0 R/.exec(rgb.dict)![1];
    expect(text).toMatch(new RegExp(`\\n${maskId} 0 obj\\n<< /Type /XObject /Subtype /Image [^\\n]*/DeviceGray`));

    // Both pages name the one image; only the first sets an opacity.
    const pages = text.match(/<< \/Type \/Page \/Parent[^\n]*/g)!;
    expect(pages).toHaveLength(2);
    const imageId = /\n(\d+) 0 obj\n<< \/Type \/XObject \/Subtype \/Image [^\n]*DeviceRGB/.exec(text)![1];
    for (const page of pages) expect(page).toContain(`/XObject << /Im0 ${imageId} 0 R >>`);
    expect(pages[0]).toContain("/ExtGState << /GS0 << /CA 0.9 /ca 0.9 >> >>");
    expect(pages[1]).not.toContain("/ExtGState");
    expect(layout.pages[0].ops).toContain("q /GS0 gs 30 0 0 15 10 20 cm /Im0 Do Q");
    expect(layout.pages[1].ops).toEqual(["q 2 0 0 1 0 0 cm /Im0 Do Q", "q 2 0 0 1 5 5 cm /Im0 Do Q"]);
  });

  it("writes the same bytes for the same pages", () => {
    const draw = () => {
      const layout = new Layout();
      layout.image(image, 1, 2, 3, 4, 0.5);
      return writePdf(layout.pages, { info: "/Title (t)", attachment, id: "00" });
    };
    expect(draw()).toEqual(draw());
  });

  it("carries the statement stamp as a small single-ink image with alpha", () => {
    const { width, height, color: ink, alpha: shape } = STATEMENT_STAMP;
    expect(ink.length + shape!.length).toBeLessThan(60_000);
    expect(inflateSync(ink).length).toBe(width * height * 3);
    expect(inflateSync(shape!).length).toBe(width * height);
  });
});
