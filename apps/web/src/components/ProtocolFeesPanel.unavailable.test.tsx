import { validateConfig } from "../config";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import mock from "../../test-support/sepolia-config.json" with { type: "json" };

// A read that failed before any rate was read: the rows say so instead of loading forever.
vi.mock("../fee-policy", async (original) => ({
  ...(await original<typeof import("../fee-policy")>()),
  useProtocolFees: () => ({
    key: "failed",
    error:
      "Current fees could not be refreshed. Transaction quotes always check onchain rates.",
  }),
}));

describe("protocol fees panel when the chain can't be read", () => {
  it("shows the rate as unavailable, not loading", async () => {
    const { ProtocolFeesPanel } = await import("./ProtocolFeesPanel");
    const config = validateConfig(mock);
    const html = renderToStaticMarkup(<ProtocolFeesPanel config={config} />);
    expect(html).toContain("Current fees could not be refreshed.");
    expect(html).not.toContain("Loading…");
    if (config.walletDeployment?.intents)
      expect(html).toContain(
        "<dt>Swap and limit-order fills</dt><dd>Unavailable</dd>",
      );
  });
});
