import { validateConfig } from "../config";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import preview from "../../public/preview-config.json" with { type: "json" };
import mock from "../../test-support/sepolia-config.json" with { type: "json" };
import { ProtocolFeesPanel } from "./ProtocolFeesPanel";
import { feeContracts, feeText, sandboxFees } from "../fee-policy";
import type { Config } from "../types";

const sandbox = (otherSwapBps: number) =>
  ({
    ...(preview as unknown as Config),
    protocolFees: { stableSwapBps: 0, otherSwapBps },
  }) as Config;

describe("protocol fees panel", () => {
  it("shows a zero fill fee as no protocol fee, and no yield fee anywhere", () => {
    const html = renderToStaticMarkup(
      <ProtocolFeesPanel config={sandbox(0)} />,
    );
    expect(html).toContain(
      "<dt>Swap and limit-order fills</dt><dd>No protocol fee</dd>",
    );
    expect(html).toContain('<td data-label="Hard cap">0.25%</td>');
    expect(html).not.toMatch(/yield fee|share of earned/i);
  });

  it("shows a nonzero fill fee as the rate the solver pays", () => {
    const html = renderToStaticMarkup(
      <ProtocolFeesPanel config={sandbox(5)} />,
    );
    expect(html).toContain(
      "<dt>Swap and limit-order fills</dt><dd>0.05% · paid by the solver</dd>",
    );
    expect(html).toContain('<td data-label="Current">0.05%</td>');
  });

  it("waits for the chain on a live deployment instead of assuming a rate", () => {
    const config = validateConfig(mock);
    const html = renderToStaticMarkup(<ProtocolFeesPanel config={config} />);
    if (config.walletDeployment?.intents)
      expect(html).toContain(
        "<dt>Swap and limit-order fills</dt><dd>Loading…</dd>",
      );
    expect(html).not.toContain("0.15%");
  });

  it("reads the intent adapter's fee, never the pool", () => {
    const config = validateConfig(mock);
    expect(feeContracts(config)).toEqual({
      intentAdapter: config.walletDeployment?.intents,
    });
    expect(sandboxFees(sandbox(7)).intentFill?.bps).toBe(7);
    expect(feeText(0)).toBe("No protocol fee");
    expect(feeText(12)).toBe("0.12%");
  });
});
