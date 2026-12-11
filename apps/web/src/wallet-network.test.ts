import { beforeEach, expect, it, vi } from "vitest";
import type { Config } from "./types";
import { ensureWalletNetwork, type ConnectedWallet } from "./wallet";
import { WalletForkMismatchError } from "./rpc";

const fork = vi.hoisted(() => ({ getBlock: vi.fn() }));
vi.mock("./rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rpc")>();
  return {
    ...actual,
    assertWalletFork: (
      config: Config,
      provider: Parameters<typeof actual.assertWalletFork>[1],
    ) => actual.assertWalletFork(config, provider, fork),
  };
});

const forkHash = `0x${"b".repeat(64)}`;
const publicHash = `0x${"c".repeat(64)}`;
const config = {
  local: true,
  chainId: 1,
  chainName: "Ethereum fork",
  rpcUrl: "http://127.0.0.1:8547",
  fork: { blockNumber: 100, blockHash: `0x${"a".repeat(64)}` },
} as Config;

function connected(chainId = 1, hash = publicHash) {
  const state = { chainId, hash };
  const provider = {
    getBlock: vi.fn(async () => ({ hash: state.hash })),
    send: vi.fn(
      async (method: string, _params: unknown[]): Promise<unknown> => {
        if (method === "eth_chainId") return `0x${state.chainId.toString(16)}`;
        if (method === "wallet_addEthereumChain") state.hash = forkHash;
        if (method === "wallet_switchEthereumChain") state.chainId = 1;
        return null;
      },
    ),
  };
  const wallet = {
    connector: "injected",
    signer: { provider },
  } as unknown as ConnectedWallet;
  const prompts = () =>
    provider.send.mock.calls.filter(([m]) => m.startsWith("wallet_"));
  return { wallet, provider, state, prompts };
}

beforeEach(() => {
  vi.clearAllMocks();
  fork.getBlock.mockResolvedValue({ hash: forkHash });
});

it("requests the local RPC even when MetaMask is already on chain ID 1, then verifies it", async () => {
  const { wallet, provider, prompts } = connected();
  const progress = vi.fn();
  await ensureWalletNetwork(wallet, config, { onProgress: progress });
  expect(prompts()).toEqual([
    [
      "wallet_addEthereumChain",
      [
        {
          chainId: "0x1",
          chainName: config.chainName,
          rpcUrls: [config.rpcUrl],
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        },
      ],
    ],
  ]);
  expect(provider.getBlock).toHaveBeenCalledTimes(2);
  expect(provider.getBlock).toHaveBeenLastCalledWith(101);
  expect(progress).toHaveBeenCalledWith(
    "Approve adding the local fork RPC in your wallet…",
  );
});

it("does not prompt again when the wallet already uses the correct fork", async () => {
  const { wallet, prompts } = connected(1, forkHash);
  await ensureWalletNetwork(wallet, config);
  expect(prompts()).toEqual([]);
});
it.each([31337, 31339])(
  "adds localhost network %i when the wallet does not know it",
  async (chainId) => {
    const hexId = "0x" + chainId.toString(16);
    const { wallet, provider, state, prompts } = connected(1);
    const request = provider.send.getMockImplementation()!;
    let added = false;
    provider.send.mockImplementation(async (method, params) => {
      if (method === "wallet_switchEthereumChain") {
        if (!added)
          throw { code: "UNKNOWN_ERROR", info: { error: { code: 4902 } } };
        state.chainId = chainId;
        return null;
      }
      if (method === "wallet_addEthereumChain") added = true;
      return request(method, params);
    });
    await ensureWalletNetwork(wallet, {
      ...config,
      chainId,
      chainName: "SEAL Localhost Ethereum",
      fork: { ...config.fork!, chainId: 1 },
    });
    expect(prompts()).toEqual([
      ["wallet_switchEthereumChain", [{ chainId: hexId }]],
      [
        "wallet_addEthereumChain",
        [
          {
            chainId: hexId,
            chainName: "SEAL Localhost Ethereum",
            rpcUrls: [config.rpcUrl],
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
          },
        ],
      ],
      ["wallet_switchEthereumChain", [{ chainId: hexId }]],
    ]);
  },
);

it("switches from an older fork to a saved local chain without asking to add it again", async () => {
  const { wallet, provider, state, prompts } = connected(31339);
  const request = provider.send.getMockImplementation()!;
  provider.send.mockImplementation(async (method, params) => {
    if (method === "wallet_addEthereumChain")
      throw Error("Network already exists");
    if (method === "wallet_switchEthereumChain") {
      state.chainId = 31337;
      state.hash = forkHash;
      return null;
    }
    return request(method, params);
  });
  await ensureWalletNetwork(wallet, {
    ...config,
    chainId: 31337,
    fork: { ...config.fork!, chainId: 1 },
  });
  expect(prompts()).toEqual([
    ["wallet_switchEthereumChain", [{ chainId: "0x7a69" }]],
  ]);
});

it("requests the configured RPC when a saved chain ID uses a different fork", async () => {
  const { wallet, prompts } = connected(31337, publicHash);
  await ensureWalletNetwork(wallet, {
    ...config,
    chainId: 31337,
    walletRpcUrl: "http://127.0.0.1:18551",
    fork: { ...config.fork!, chainId: 1 },
  });
  expect(prompts()).toEqual([
    [
      "wallet_addEthereumChain",
      [
        expect.objectContaining({
          chainId: "0x7a69",
          rpcUrls: ["http://127.0.0.1:18551"],
        }),
      ],
    ],
  ]);
});

it("adds the requested network when MetaMask wraps an unknown chain as an internal error", async () => {
  const { wallet, state, provider, prompts } = connected(1);
  const request = provider.send.getMockImplementation()!;
  provider.send.mockImplementation(async (method, params) => {
    if (method === "wallet_switchEthereumChain")
      throw {
        code: -32603,
        message: 'Unrecognized chain ID "0x2105"',
      };
    if (method === "wallet_addEthereumChain") state.chainId = 8453;
    return request(method, params);
  });
  await ensureWalletNetwork(wallet, {
    ...config,
    local: false,
    fork: undefined,
    chainId: 8453,
    chainName: "Base",
  });
  expect(prompts().map(([method]) => method)).toEqual([
    "wallet_switchEthereumChain",
    "wallet_addEthereumChain",
  ]);
});

it("adds the fork RPC before switching from another chain, including wallets that only add it", async () => {
  const { wallet, prompts } = connected(8453);
  await ensureWalletNetwork(wallet, config);
  expect(prompts().map(([method]) => method)).toEqual([
    "wallet_addEthereumChain",
    "wallet_switchEthereumChain",
  ]);
});

it("rejects the funding network if the wallet ignores the RPC update", async () => {
  const { wallet, provider } = connected();
  provider.getBlock.mockResolvedValue({ hash: publicHash });
  await expect(ensureWalletNetwork(wallet, config)).rejects.toBeInstanceOf(
    WalletForkMismatchError,
  );
});

it("reports an added but unselected RPC, then rechecks without another add prompt", async () => {
  const { wallet, provider, state, prompts } = connected();
  provider.getBlock.mockImplementation(async () => ({ hash: state.hash }));
  const request = provider.send.getMockImplementation()!;
  provider.send.mockImplementation(async (method, params) => {
    if (method === "wallet_addEthereumChain") return null;
    return request(method, params);
  });
  await expect(ensureWalletNetwork(wallet, config)).rejects.toMatchObject({
    rpcAdded: true,
  });
  expect(prompts()).toHaveLength(1);
  await expect(
    ensureWalletNetwork(wallet, config, { forkRpcAdded: true }),
  ).rejects.toMatchObject({ rpcAdded: true });
  expect(prompts()).toHaveLength(1);
  state.hash = forkHash;
  await ensureWalletNetwork(wallet, config, { forkRpcAdded: true });
  expect(prompts()).toHaveLength(1);
});

it("stops on a declined network prompt without signing or requesting it again", async () => {
  const { wallet, provider, prompts } = connected();
  const request = provider.send.getMockImplementation()!;
  const declined = { code: 4001, message: "Declined" };
  provider.send.mockImplementation(async (method, params) => {
    if (method === "wallet_addEthereumChain") throw declined;
    return request(method, params);
  });
  await expect(ensureWalletNetwork(wallet, config)).rejects.toBe(declined);
  expect(prompts()).toHaveLength(1);
});

it("propagates a failed fork read instead of treating an offline RPC as a network mismatch", async () => {
  const { wallet, prompts } = connected();
  fork.getBlock.mockRejectedValue(new Error("Local RPC offline"));
  await expect(ensureWalletNetwork(wallet, config)).rejects.toThrow(
    "Local RPC offline",
  );
  expect(prompts()).toEqual([]);
});

it("does not send wallet management methods to an Anvil account", async () => {
  const { wallet, prompts } = connected(1, forkHash);
  wallet.connector = "local";
  await ensureWalletNetwork(wallet, config);
  expect(prompts()).toEqual([]);
});

it("adds an unknown public network and explicitly switches if adding does not select it", async () => {
  const { wallet, provider, prompts } = connected(8453);
  const request = provider.send.getMockImplementation()!;
  let added = false;
  provider.send.mockImplementation(async (method, params) => {
    if (method === "wallet_switchEthereumChain" && !added) throw { code: 4902 };
    if (method === "wallet_addEthereumChain") added = true;
    return request(method, params);
  });
  await ensureWalletNetwork(wallet, {
    ...config,
    local: false,
    fork: undefined,
  });
  expect(prompts().map(([method]) => method)).toEqual([
    "wallet_switchEthereumChain",
    "wallet_addEthereumChain",
    "wallet_switchEthereumChain",
  ]);
  expect(provider.getBlock).not.toHaveBeenCalled();
});
