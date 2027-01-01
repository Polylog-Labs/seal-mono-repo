import { beforeEach, expect, it, vi } from "vitest";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { closingRate, readPositions } from "./chain";
import { readMarket, walletBalances } from "./market";
import { readDesk, type Snapshot } from "./desk";
import type { Config } from "../types";
import type { SealAccountWallet } from "../seal-account";
import type { MarginPosition } from "./quotes";

vi.mock("../rpc", () => ({
  accountRpc: () => ({ getBlockNumber: async () => 101 }),
}));
vi.mock("../config", () => ({ isLocalConfig: () => false }));
vi.mock("./chain", () => ({ closingRate: vi.fn(), readPositions: vi.fn() }));
vi.mock("./market", () => ({ readMarket: vi.fn(), walletBalances: vi.fn() }));
const preview = vi.hoisted(() => vi.fn());
vi.mock("@seal-pool/sdk/stark", () => ({ readPayoutPreview: preview }));

const market = testMarket();
const config = {
  chainId: 1,
  sealPool: { marginAdapters: [{ open: true }] },
  walletDeployment: {
    positions: ["USDC", "WETH"].map((symbol, i) => ({
      id: String(i + 1),
      symbol,
      underlying: market.reserves[symbol].address,
      decimals: market.reserves[symbol].decimals,
      mode: "idle",
    })),
  },
} as unknown as Config;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readMarket).mockResolvedValue(market);
  vi.mocked(walletBalances).mockResolvedValue([
    { symbol: "WETH", balance: 7n },
  ]);
  vi.mocked(closingRate).mockResolvedValue(2n);
  vi.mocked(readPositions).mockResolvedValue([]);
});

it("publishes the pinned market and wallet funding independently of slow fees or history", async () => {
  const fee = deferred<bigint>();
  const history = deferred<MarginPosition[]>();
  vi.mocked(closingRate).mockImplementation(async (_, __, funding) =>
    funding === "wallet" ? 0n : fee.promise,
  );
  vi.mocked(readPositions).mockReturnValue(history.promise);
  const updates: Snapshot[] = [];
  const done = readDesk(
    { config, address: "owner" },
    new AbortController().signal,
    new Map(),
    (s) => updates.push(s),
  );
  await vi.waitFor(() => expect(updates.at(-1)?.sources[0]?.balance).toBe(7n));
  expect(updates[0]).toMatchObject({
    market,
    sources: [],
    fees: {},
    checkingPositions: true,
  });
  expect(updates.at(-1)?.fees).toEqual({ wallet: 0n });
  expect(updates.at(-1)?.checkingPositions).toBe(true);
  expect(vi.mocked(readMarket).mock.calls[0][2]).toBe(101);
  expect(vi.mocked(walletBalances).mock.calls[0][1]).toBe(101);
  expect(vi.mocked(readPositions).mock.calls[0][6]).toBe(101);
  fee.resolve(3n);
  history.resolve([]);
  expect(await done).toMatchObject({
    checkingPositions: false,
    fees: { wallet: 0n, seal: 3n },
    incomplete: false,
  });
  expect(updates[0].fees).toEqual({});
  expect(updates[0].sources).toEqual([]);
});

it("preserves successful results when one adapter fails and checks every listed SEAL asset", async () => {
  const wallet = {
    sdk: { options: {} },
    collectable: [5n, 4n, 3n].map((value) => ({ note: { asset: 1n, value } })),
  } as unknown as SealAccountWallet;
  preview.mockResolvedValue({ quote: (assets: bigint) => ({ assets }) });
  const position = { account: "public" } as MarginPosition;
  vi.mocked(readPositions)
    .mockResolvedValueOnce([position])
    .mockRejectedValueOnce(new Error("offline"));
  const done = await readDesk(
    { config, address: "owner", wallet, marginKey: new Uint8Array(32) },
    new AbortController().signal,
    new Map(),
    () => {},
  );
  expect(done).toMatchObject({
    checkingPositions: false,
    incomplete: true,
    positions: [position],
  });
  expect(preview.mock.calls.map(([, id]) => id)).toEqual(["1", "2"]);
  expect(done.sources.map(({ balance }) => balance)).toEqual([9n, 0n, 7n]);
});

it("does not publish abandoned account results", async () => {
  const pending = deferred<MarginPosition[]>();
  vi.mocked(readPositions).mockReturnValue(pending.promise);
  const controller = new AbortController();
  const publish = vi.fn();
  const done = readDesk(
    { config, address: "owner" },
    controller.signal,
    new Map(),
    publish,
  );
  await vi.waitFor(() => expect(readPositions).toHaveBeenCalledOnce());
  controller.abort();
  const count = publish.mock.calls.length;
  pending.resolve([]);
  await expect(done).rejects.toMatchObject({ name: "AbortError" });
  expect(publish).toHaveBeenCalledTimes(count);
});
