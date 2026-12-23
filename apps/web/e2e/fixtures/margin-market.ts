/** Deterministic reserves for isolated tests. No UI bundle imports this file. */
import { marginNetworks } from "../../../shared/margin-markets";
import {
  convert,
  RAY,
  type MarginMarket,
  type Reserve,
} from "../../src/margin/quotes";

export function testMarket(chain: 1 | 8453 = 1) {
  const network = marginNetworks[chain];
  function reserve(
    address: string,
    id: number,
    price: bigint,
    decimals: number,
  ): Reserve {
    return {
      address,
      id,
      price,
      decimals,
      ltv: 8000n,
      threshold: 8400n,
      supplyRate: RAY / 100n,
      borrowRate: RAY / 40n,
      active: true,
      frozen: false,
      borrow: true,
      flash: true,
      aToken: address,
      settlement: true,
    };
  }
  const market: MarginMarket = {
    network,
    instrument: { base: "WETH", quote: "USDC" },
    time: Math.floor(Date.now() / 1000),
    premium: 5n,
    reserves: {
      WETH: reserve(network.WETH, 3, 2000_00000000n, 18),
      wstETH: reserve(network.wstETH, 9, 2400_00000000n, 18),
      USDC: reserve(network.USDC, 15, 1_00000000n, 6),
      EURC: reserve(
        "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c",
        41,
        1_10000000n,
        6,
      ),
    },
    modes: [
      {
        id: 8,
        ltv: 9300n,
        threshold: 9500n,
        collateral: 1n << 9n,
        borrowable: 1n << 3n,
      },
    ],
    cost: async (input, output, amount) =>
      convert(market, amount, output, input),
    stake: async (value) => (value * 5n) / 6n,
    liquid: async () => true,
    history: async () => [],
  };
  return market;
}
