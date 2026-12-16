import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { gweiText, highGas, type GasLevel } from "./gas-level";
import { GasLevelNotice } from "./components/GasLevelNotice";
import { clearRelayBatch, readRelayBatch } from "./relay-batch";

const GWEI = 1_000_000_000n;
/** The relayer's gas: the next base fee, and its 30-day median. */
const level = (base: bigint, median: bigint | null): GasLevel => ({
  priceWei: base + base / 8n + GWEI,
  baseFeeWei: base,
  median30dWei: median,
  hours: 720,
  since: 1_762_900_000,
  source: "ethereum-mainnet",
});

describe("gas level", () => {
  it("is high only when the next base fee is above 120% of its 30-day median", () => {
    expect(highGas(undefined)).toBeUndefined();
    expect(highGas(level(12n * GWEI, null))).toBeUndefined();
    expect(highGas(level(12n * GWEI, 10n * GWEI))).toBeUndefined();
    expect(highGas(level(9n * GWEI, 10n * GWEI))).toBeUndefined();
    expect(highGas(level(12n * GWEI + 1n, 10n * GWEI))).toEqual({
      percent: 20,
      gwei: "12",
      median: "10",
    });
    expect(highGas(level(12_400_000_000n, 9_100_000_000n))).toEqual({
      percent: 36,
      gwei: "12",
      median: "9.1",
    });
    // Mainnet's gas is often under a gwei: the start price's tip and headroom don't count.
    expect(highGas(level(421_000_000n, 310_000_000n))).toEqual({
      percent: 35,
      gwei: "0.42",
      median: "0.31",
    });
    expect(highGas(level(310_000_000n, 310_000_000n))).toBeUndefined();
  });

  it("formats gwei to two significant digits, whole from 10", () => {
    expect(gweiText(123_456_000_000n)).toBe("123");
    expect(gweiText(12_600_000_000n)).toBe("13");
    expect(gweiText(9_140_000_000n)).toBe("9.1");
    expect(gweiText(41_234_567n)).toBe("0.041");
  });

  it("groups the current price with the comparison and stays quiet within 20%", () => {
    const html = renderToStaticMarkup(
      createElement(GasLevelNotice, {
        level: level(12_400_000_000n, 9_100_000_000n),
      }),
    );
    expect(html).toContain("Gas is high");
    expect(html).toContain("12 gwei");
    expect(html).toContain("36% above the 30-day median of 9.1 gwei");
    expect(
      renderToStaticMarkup(
        createElement(GasLevelNotice, { level: level(11n * GWEI, 10n * GWEI) }),
      ),
    ).toBe("");
  });
});

describe("the relayer's batch queue, as the app reads it", () => {
  afterEach(() => clearRelayBatch());
  const config = {
    chainId: 11155111,
    relayerUrl: "https://relayer.test",
    sealPool: { pool: "0x00000000000000000000000000000000000000a1" },
  } as never;
  const off = { enabled: false, reason: "disabled" };

  it("is read once per interval, shared by every reader", async () => {
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify(off), { status: 200 }),
    );
    const [a, b] = await Promise.all([
      readRelayBatch(config, 10_000, fetcher as never),
      readRelayBatch(config, 10_000, fetcher as never),
    ]);
    expect(a).toEqual(off);
    expect(b).toEqual(off);
    await readRelayBatch(config, 10_000, fetcher as never);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toBe(
      "https://relayer.test/relay/batch",
    );
  });

  it("gives nothing for a malformed answer, a refusal, or no relayer", async () => {
    const malformed = vi.fn(
      async () =>
        new Response(JSON.stringify({ enabled: true }), { status: 200 }),
    );
    expect(await readRelayBatch(config, 0, malformed as never)).toBeUndefined();
    const busy = vi.fn(
      async () =>
        new Response("{}", { status: 429, headers: { "retry-after": "5" } }),
    );
    expect(await readRelayBatch(config, 0, busy as never)).toBeUndefined();
    expect(busy).toHaveBeenCalledTimes(1);
    const none = vi.fn();
    expect(
      await readRelayBatch(
        { ...(config as object), relayerUrl: undefined } as never,
        0,
        none as never,
      ),
    ).toBeUndefined();
    expect(
      await readRelayBatch(
        { ...(config as object), preview: true } as never,
        0,
        none as never,
      ),
    ).toBeUndefined();
    expect(none).not.toHaveBeenCalled();
  });
});
