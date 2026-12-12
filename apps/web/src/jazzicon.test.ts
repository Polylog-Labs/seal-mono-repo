import { describe, expect, it } from "vitest";
import { jazzicon, jazziconSeed } from "./jazzicon";

/**
 * Recorded from @metamask/jazzicon 2.0.0 (diameter 100, seed from the address's first four
 * bytes, as MetaMask seeds it). The port was also compared with the package on 5,000 random
 * addresses with no differences; these keep it pinned without the dependency.
 */
const METAMASK: Record<string, { background: string; shapes: [string, string][] }> = {
  "0xA4a5000000000000000000000000000000007FA7": {
    background: "#035E56",
    shapes: [
      ["translate(-21.387876138182058 8.820009366605403) rotate(222.8 50 50)", "#018E72"],
      ["translate(31.00407748222949 -29.751209637306452) rotate(371.5 50 50)", "#C81477"],
      ["translate(17.760297680530947 -81.58677873117362) rotate(386.8 50 50)", "#FA3A00"],
    ],
  },
  "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed": {
    background: "#1885F2",
    shapes: [
      ["translate(23.982078753784606 17.824033626244525) rotate(142.3 50 50)", "#FB1849"],
      ["translate(-44.21714023478968 -12.339415781912413) rotate(285.4 50 50)", "#2353E1"],
      ["translate(54.44857651680698 55.965966713798096) rotate(82.4 50 50)", "#F5DC00"],
    ],
  },
  "0x0000000000000000000000000000000000000000": {
    background: "#1897F2",
    shapes: [
      ["translate(11.216656827476617 -16.66972069760476) rotate(458.4 50 50)", "#2362E1"],
      ["translate(-48.01081028015691 24.976098860895725) rotate(268.8 50 50)", "#F94301"],
      ["translate(-28.363293997816946 92.12504962713555) rotate(117.3 50 50)", "#FA7900"],
    ],
  },
};

describe("jazzicon", () => {
  it("draws the icon MetaMask draws for the same address", () => {
    for (const [address, want] of Object.entries(METAMASK)) {
      const icon = jazzicon(address, 100);
      expect(icon.background).toBe(want.background);
      expect(
        icon.shapes.map((shape) => [
          `translate(${shape.x} ${shape.y}) rotate(${shape.rotate.toFixed(1)} 50 50)`,
          shape.fill,
        ]),
      ).toEqual(want.shapes);
    }
  });

  it("seeds from the first four bytes, case-insensitively, and tolerates a partial address", () => {
    expect(jazziconSeed("0xA4a50000")).toBe(0xa4a50000);
    expect(jazzicon("0xa4a5000000000000000000000000000000007fa7")).toEqual(
      jazzicon("0xA4A5000000000000000000000000000000007FA7"),
    );
    expect(jazziconSeed("")).toBe(0);
    expect(jazzicon("0x").shapes).toHaveLength(3);
  });
});
