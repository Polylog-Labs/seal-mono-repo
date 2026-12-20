import { AbiCoder, ZeroAddress, getAddress, id, type Provider } from "ethers";
import { describe, it, expect } from "vitest";
import {
  grossForPayout,
  payoutAssets,
  readPayoutPreview,
  readPayoutQuote,
} from "./payout.js";
import { positionId } from "./position.js";

const addr = (pair: string) => getAddress("0x" + pair.repeat(20));
const recipient = addr("b2");
const relay = { executor: addr("a1"), publicFee: 1n };
const ray = 10n ** 27n;

describe("a payout with a public relay fee", () => {
  it("adds the public fee once and finds the minimum gross even for two rounded burns", () => {
    expect(grossForPayout(2n, undefined, recipient, relay)).toBe(3n);
    expect(grossForPayout(2n, 2n * ray, recipient)).toBe(2n);
    expect(grossForPayout(2n, 2n * ray, relay.executor, relay)).toBe(3n);
    expect(() => grossForPayout(0n, ray, recipient, relay)).toThrow();
    expect(() => grossForPayout(1n, ray - 1n, recipient, relay)).toThrow();
    for (const index of [
      ray,
      ray + 1n,
      (3n * ray) / 2n,
      2n * ray,
      4n * ray + 1n,
    ]) {
      for (let fee = 1n; fee <= 8n; fee++) {
        for (let net = 1n; net <= 24n; net++) {
          const offer = { ...relay, publicFee: fee };
          const gross = grossForPayout(net, index, recipient, offer);
          expect(
            payoutAssets({ assets: gross, index }, recipient, offer) - fee,
          ).toBeGreaterThanOrEqual(net);
          const debit = (n: bigint) => (n * ray + index - 1n) / index;
          expect(
            gross - 1n < net + fee ||
              debit(gross - 1n) < debit(net) + debit(fee),
          ).toBe(true);
        }
      }
    }
  });
  it("bounds the debit and covers split rounding as the index grows", () => {
    for (const index of [ray, (3n * ray) / 2n, 2n * ray, 4n * ray + 1n]) {
      const upper = index / ray + 1n;
      for (const fee of [1n, 2n, 13n, 1_000_003n]) {
        const offer = { ...relay, publicFee: fee };
        for (const net of [1n, 3n, 17n, 100_000000n]) {
          const assets = grossForPayout(
            net,
            index,
            recipient,
            offer,
            "settlement",
          );
          expect(assets).toBeLessThanOrEqual(net + fee + upper);
          for (const at of [index, (index + upper * ray) / 2n, upper * ray]) {
            const paid = payoutAssets({ assets, index: at }, recipient, offer);
            expect(paid - fee).toBeGreaterThanOrEqual(net);
          }
        }
      }
    }
  });
  it("reserves the fee first and never rounds a positive net to zero", () => {
    const quote = { assets: 3n, index: (3n * ray) / 2n };
    expect(payoutAssets(quote, recipient, relay)).toBe(2n);
    expect(payoutAssets(quote, recipient)).toBe(3n);
    expect(payoutAssets(quote, relay.executor.toLowerCase(), relay)).toBe(3n);
    expect(payoutAssets(quote, recipient, { ...relay, publicFee: 3n })).toBe(
      3n,
    );
    expect(payoutAssets({ assets: 3n }, recipient, relay)).toBe(3n);
    expect(() =>
      payoutAssets({ assets: 2n, index: 2n * ray }, recipient, relay),
    ).toThrow("too small");
    expect(() =>
      payoutAssets(quote, recipient, { ...relay, publicFee: 4n }),
    ).toThrow("cover");
  });

  it("matches the largest payable net across several indices and quote sizes", () => {
    for (const index of [
      ray,
      ray + 1n,
      (11n * ray) / 10n,
      (3n * ray) / 2n,
      2n * ray,
      4n * ray + 1n,
    ]) {
      const debit = (n: bigint) => (n * ray + index - 1n) / index;
      for (let assets = 2n; assets <= 24n; assets++) {
        for (let fee = 1n; fee < assets; fee++) {
          let net = assets - fee;
          while (net > 0n && debit(net) + debit(fee) > debit(assets)) net--;
          const pay = () =>
            payoutAssets({ assets, index }, recipient, {
              ...relay,
              publicFee: fee,
            });
          if (net === 0n) expect(pay).toThrow("too small");
          else expect(pay()).toBe(net + fee);
        }
      }
    }
  });
});

describe("a withdrawal review uses public position values at one block", () => {
  const pool = addr("c3"),
    token = addr("d4"),
    receipt = addr("e5"),
    market = addr("f6");
  const position = positionId(token, "aave");
  const shares = 3_000_000n;
  function node(supply = 100_000_000n, index = (3n * ray) / 2n, assets = 100n) {
    const calls: { to: string; data: string; blockTag: number }[] = [];
    const abi = AbiCoder.defaultAbiCoder();
    const word = (value: bigint) => abi.encode(["uint256"], [value]);
    const address = (value: string) => abi.encode(["address"], [value]);
    const rpc = {
      getBlockNumber: async () => 77,
      call: async (tx: (typeof calls)[number]) => {
        calls.push(tx);
        switch (tx.data.slice(0, 10)) {
          case id("totalShares(uint256)").slice(0, 10):
            return word(supply);
          case id("weth()").slice(0, 10):
            return address(token);
          case id("aTokenOf(address)").slice(0, 10):
            return address(receipt);
          case id("balanceOf(address)").slice(0, 10):
            return word(assets);
          case id("aavePool()").slice(0, 10):
            return address(market);
          case id("getReserveNormalizedIncome(address)").slice(0, 10):
            return word(index);
          default:
            throw new Error("Unexpected call");
        }
      },
    } as unknown as Provider;
    return { rpc, calls };
  }
  it("rejects an understated rate for typed withdrawals, keeping fixed-share quotes available", async () => {
    const { rpc } = node(100_000_000_000n);
    const preview = await readPayoutPreview(
      { rpc, pool, chainId: 1n },
      position,
    );
    for (const route of [undefined, relay])
      expect(() => preview.sharesForNet(2n, recipient, route)).toThrow(
        /Aave balance/,
      );
    expect(preview.quote(100_000_000_000n).assets).toBe(100n);
  });
  it("covers a typed payout when the income index advances before the split", async () => {
    // USDC on a local fork. The same gross lost one unit between review and mining.
    const index = 1_197_856_702_364_040_313_666_406_924n;
    const mined = 1_197_856_712_446_581_109_471_602_773n;
    const net = 100_000000n;
    const offer = { ...relay, publicFee: 10_786403n };
    const { rpc } = node(500_000000n * 1_000_000n, index, 500_000000n);
    const preview = await readPayoutPreview(
      { rpc, pool, chainId: 1n },
      position,
    );
    const gross = grossForPayout(net, index, recipient, offer);
    expect(
      payoutAssets({ assets: gross, index: mined }, recipient, offer) -
        offer.publicFee,
    ).toBe(net - 1n);

    const shares = preview.sharesForNet(net, recipient, offer);
    const quote = preview.quote(shares);
    expect(quote.assets).toBeLessThanOrEqual(net + offer.publicFee + 2n);
    for (const rate of [index, mined, 2n * ray]) {
      expect(
        payoutAssets({ ...quote, index: rate }, recipient, offer) -
          offer.publicFee,
      ).toBeGreaterThanOrEqual(net);
    }
    expect(preview.sharesForNet(net, offer.executor, offer)).toBe(
      (net + offer.publicFee) * 1_000_000n,
    );
    expect(
      preview.sharesForNet(net, recipient, { ...relay, publicFee: 0n }),
    ).toBe(net * 1_000_000n);
  });
  it("quotes direct and batch fees locally from a shared snapshot", async () => {
    const { rpc, calls } = node();
    const preview = await readPayoutPreview(
      { rpc, pool, chainId: 1n },
      position,
    );
    const quote = preview.quote(shares);
    // Two scaled debits need four gross units for two net, despite a fee of one.
    expect(preview.sharesForNet(2n, recipient, relay)).toBe(4_000_000n);
    expect(preview.sharesForNet(2n, recipient)).toBe(2_000_000n);
    expect(() => preview.quote(101_000_000n)).toThrow("exceeds");
    expect(() => preview.quote(-1n)).toThrow("Negative");
    expect(quote).toEqual({ assets: 3n, index: (3n * ray) / 2n });
    expect(payoutAssets(quote, recipient, relay)).toBe(2n);
    expect(payoutAssets(quote, recipient, { ...relay, publicFee: 0n })).toBe(
      3n,
    );
    expect(calls.map((c) => c.to.toLowerCase())).toEqual(
      [pool, pool, receipt, pool, market].map((c) => c.toLowerCase()),
    );
    for (const { blockTag, data } of calls) {
      expect(blockTag).toBe(77);
      for (const v of [recipient, relay.executor, shares.toString(16)])
        expect(data.toLowerCase()).not.toContain(
          v.toLowerCase().replace(/^0x/, ""),
        );
    }
  });
  it("leaves idle, wrapped ETH and the existing Sepolia deployment on the unsplit quote", async () => {
    const { rpc, calls } = node();
    const live = "0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3";
    const options = { rpc, pool: live, chainId: 11155111n };
    const idle = await readPayoutPreview(options, positionId(token, "idle"));
    const net = 5_000_000000n;
    const direct = { ...relay, publicFee: 10_606000n };
    expect(idle.sharesForNet(net, recipient, direct)).toBe(5_010_606000n);
    expect(idle.sharesForNet(net, recipient, relay)).toBe(net + 1n);
    expect(idle.sharesForNet(net, recipient)).toBe(net);
    expect(
      await readPayoutQuote(options, positionId(token, "idle"), shares),
    ).toEqual({ assets: shares });
    expect(calls).toHaveLength(0);
    expect(await readPayoutQuote(options, position, shares)).toEqual({
      assets: 3n,
    });
    expect(
      await readPayoutQuote(
        { ...options, pool },
        positionId(ZeroAddress, "aave"),
        shares,
      ),
    ).toEqual({ assets: 3n });
    expect(calls.some((c) => c.to.toLowerCase() === market.toLowerCase())).toBe(
      false,
    );
    expect(
      (await readPayoutQuote({ ...options, pool }, position, shares)).index,
    ).toBe((3n * ray) / 2n);
    expect(
      (await readPayoutQuote({ ...options, chainId: 1n }, position, shares))
        .index,
    ).toBe((3n * ray) / 2n);
  });
});
