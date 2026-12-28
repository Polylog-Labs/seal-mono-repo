import { expect, it } from "vitest";
import ethereum from "../../../config/ethereum/mainnet-config.json";
import base from "../../../config/base/mainnet-config.json";
import { validateConfig } from "./config";

for (const [network, chainId, record, block, count] of [
  ["ethereum", 1, ethereum, 26729184, 12],
  ["base", 8453, base, 76364264, 7],
] as const) {
  it(`loads the ${network} pool and its registered positions from the public records`, () => {
    const config = validateConfig(record);
    expect(config.chainId).toBe(chainId);
    expect(config.local).toBe(false);
    expect(config.preview).toBeFalsy();
    expect(config.pool).toBe("0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3");
    expect(config.rpcPolicy?.checkpoint.number).toBe(block);
    expect(config.walletDeployment?.fromBlock).toBe(block);
    expect(config.tokens).toHaveLength(chainId === 8453 ? 4 : 7);
    expect(config.sealPool?.positions).toHaveLength(count);
    expect(config.relayerUrl).toBe(`https://intent-${network}.sealpool.app`);
    expect(config.sealPool?.marginAdapters ?? []).toHaveLength(
      chainId === 8453 ? 1 : 0,
    );
  });
}
