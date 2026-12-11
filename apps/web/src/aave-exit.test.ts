import { describe, expect, it, vi } from "vitest";
import { AbiCoder, id, toBeHex } from "ethers";
import type { Config } from "./types";
import { aaveExitProblem } from "./aave-exit";

const pool = `0x${"11".repeat(20)}`;

const aavePool = `0x${"33".repeat(20)}`;
const asset = `0x${"44".repeat(20)}`;

const ACTIVE = 1n << 56n;
const PAUSED = 1n << 60n;
const coder = AbiCoder.defaultAbiCoder();

/** A JSON-RPC-ish provider answering the vault and Aave reads by selector. */
function chain(configuration: bigint, maxWithdraw = 10n ** 18n) {
  const answers: Record<string, string> = {
    [id("totalShares(uint256)").slice(0, 10)]: coder.encode(["uint256"], [maxWithdraw]),
    [id("previewRedeem(uint256,uint256)").slice(0, 10)]: coder.encode(["uint256"], [maxWithdraw]),
    [id("aavePool()").slice(0, 10)]: coder.encode(["address"], [aavePool]),
    [id("getConfiguration(address)").slice(0, 10)]: coder.encode(["uint256"], [configuration | (1n << 252n)]),
    [id("getVirtualUnderlyingBalance(address)").slice(0, 10)]: coder.encode(["uint128"], [5n * 10n ** 18n]),
  };
  const call = vi.fn(async (tx: { data: string; to: string }) => {
    const answer = answers[tx.data.slice(0, 10)];
    if (!answer)
      throw Object.assign(new Error("execution reverted"), {
        code: "CALL_EXCEPTION",
      });
    return answer;
  });
  return {
    getBlockNumber: async () => 100,
    call,
    getNetwork: async () => ({ chainId: 1n }),
    resolveName: async (name: string) => name,
  };
}
const config = { pool } as Config;
const weth = { id: toBeHex((1n << 160n) | BigInt(asset), 32), mode: "aave", symbol: "WETH", decimals: 18 };

describe("Aave's gate on exits", () => {
  it("says Aave paused withdrawals instead of failing in simulation", async () => {
    const provider = chain(ACTIVE | PAUSED);
    await expect(
      aaveExitProblem(config, weth, 10n ** 17n, provider as never),
    ).resolves.toBe("Aave has paused withdrawals for this asset.");
    // The reads go to the vault and to Aave itself, nowhere else.
    const targets = new Set(
      provider.call.mock.calls.map(([tx]) =>
        (tx as { to: string }).to.toLowerCase(),
      ),
    );
    for (const target of targets)
      expect([pool, aavePool]).toContain(target);
  });

  it("names how much Aave can pay out when the amount is more", async () => {
    await expect(
      aaveExitProblem(config, weth, 2n * 10n ** 18n, chain(ACTIVE) as never),
    ).resolves.toMatch(/can pay out only 1\.0 WETH/);
    await expect(
      aaveExitProblem(config, weth, 10n ** 17n, chain(ACTIVE) as never),
    ).resolves.toBeUndefined();
  });

  it("measures assets still to be moved in against Aave's cash, not what the vault holds", async () => {
    const problem = (assets: bigint, provider = chain(ACTIVE, 0n)) =>
      aaveExitProblem(config, weth, assets, provider as never, true);
    // An empty vault: the first withdrawal paid out this way.
    await expect(problem(4n * 10n ** 18n)).resolves.toBeUndefined();
    await expect(problem(6n * 10n ** 18n)).resolves.toMatch(
      /can pay out only 5\.0 WETH/,
    );
    await expect(problem(1n, chain(ACTIVE | PAUSED, 0n))).resolves.toBe(
      "Aave has paused withdrawals for this asset.",
    );
  });

  it("leaves idle positions and unreadable state to the chain", async () => {
    await expect(
      aaveExitProblem(
        config,
        { ...weth, mode: "idle" },
        1n,
        chain(PAUSED) as never,
      ),
    ).resolves.toBeUndefined();
    const down = {
      getBlockNumber: async () => Promise.reject(new Error("rpc")),
    };
    await expect(
      aaveExitProblem(config, weth, 1n, down as never),
    ).resolves.toBeUndefined();
  });
});
