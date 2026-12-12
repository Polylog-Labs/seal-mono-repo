import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CombineNotesCard } from "./CombineNotesCard";
import type { PositionNotes } from "../combine-notes";

const usd = (n: number) => BigInt(Math.round(n * 100)) * 10n ** 4n;
const row: PositionNotes = {
  id: "0xb1",
  label: "USDT · Idle",
  symbol: "USDT",
  mode: "idle",
  decimals: 6,
  notes: 3,
  held: 1,
  assets: usd(5100),
  oneAction: usd(5000),
  combine: true,
  each: [
    { assets: usd(4000), held: false },
    { assets: usd(1000), held: true },
    { assets: usd(80.5), held: false },
    { assets: usd(19.5), held: false },
  ],
};
const render = (hidden = false) =>
  renderToStaticMarkup(
    <CombineNotesCard
      rows={[row]}
      unfinished={[]}
      labelOf={() => undefined}
      incoming={0}
      canSponsor
      busy={false}
      hidden={hidden}
      feeOptions={[]}
      feePosition=""
      chooseFee={() => {}}
      combine={() => {}}
      collect={() => {}}
      finish={() => {}}
    />,
  );

describe("a balance's row in Your notes", () => {
  it("is a closed button, with no arrow, beside its own Combine button", () => {
    const html = render();
    expect(html).toMatch(
      /<button type="button" class="combine-notes-toggle" aria-expanded="false" aria-controls="[^"]+">/,
    );
    expect(html).not.toMatch(/chevron|arrow-/);
    // Combine is not inside the row's button.
    const toggle = html.slice(
      html.indexOf('class="combine-notes-toggle"'),
      html.indexOf("</button>"),
    );
    expect(toggle).not.toContain("Combine 3");
    expect(html).toContain("Combine 3 → 1");
  });

  it("holds each note's amount, largest first, and marks the one an order holds", () => {
    const html = render();
    const notes = [
      ...html.matchAll(
        /<li><span[^>]*>Note (\d+)<\/span><span[^>]*>([^<]+)<\/span>(<span[^>]*>([^<]+)<\/span>)?<\/li>/g,
      ),
    ].map((m) => [m[1], m[2], m[4] ?? ""]);
    expect(notes).toEqual([
      ["1", "4,000 USDT", ""],
      ["2", "1,000 USDT", "In an open order"],
      ["3", "80.5 USDT", ""],
      ["4", "19.5 USDT", ""],
    ]);
    expect(html).toContain('aria-label="USDT · Idle notes"');
  });

  it("masks the amounts with the balance hidden", () => {
    expect(render(true)).not.toContain("4,000 USDT");
  });
});
