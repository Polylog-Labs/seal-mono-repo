import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateConfig } from "./config";
import preview from "../public/preview-config.json";
const config = validateConfig(preview);
const address = "0x1234567890abcdef1234567890abcdef12345678";
beforeEach(() => {
  vi.resetModules();
});
afterEach(() => vi.unstubAllGlobals());
function browser() {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.stubGlobal("localStorage", {
    getItem: vi.fn(),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  return window;
}
it("connects the selected announced provider without switching chains or requesting signatures", async () => {
  const window = browser();
  const requests: string[] = [];
  const provider = {
    request: vi.fn(async ({ method }: { method: string }) => {
      requests.push(method);
      return method === "eth_requestAccounts" ? [address] : "0x2105";
    }),
  };
  const other = { request: vi.fn() };
  window.addEventListener("eip6963:requestProvider", () => {
    for (const [rdns, name, wallet] of [
      ["io.rabby", "Rabby", other],
      ["io.metamask", "MetaMask", provider],
    ] as const)
      window.dispatchEvent(
        new CustomEvent("eip6963:announceProvider", {
          detail: { info: { rdns, name }, provider: wallet },
        }),
      );
  });
  const { discoverWallets } = await import("./injected-wallets");
  const wallets = discoverWallets();
  expect(wallets).toHaveLength(2);
  const { connectInjected } = await import("./wallet");
  const connected = await connectInjected(config, wallets[1]);
  expect(connected.address.toLowerCase()).toBe(address);
  expect(connected.providerId).toBe("io.metamask");
  expect(other.request).not.toHaveBeenCalled();
  expect(requests).toContain("eth_requestAccounts");
  expect(
    requests.some((method) => /sign|switch|sendTransaction/.test(method)),
  ).toBe(false);
});
it("does not let blocked optional storage turn a successful connection into a failure", async () => {
  browser();
  vi.stubGlobal("localStorage", {
    setItem: () => {
      throw new Error("disabled");
    },
    removeItem: () => {
      throw new Error("disabled");
    },
  });
  const { rememberWallet, forgetWallet } = await import("./wallet-connection");
  expect(
    rememberWallet(
      {
        address,
        name: "MetaMask",
        connector: "injected",
        providerId: "io.metamask",
      },
      "injected",
      config,
    ).address,
  ).toBe(address);
  expect(() => forgetWallet()).not.toThrow();
});

it("reuses an authorized funding wallet without requesting its permissions again", async () => {
  browser();
  const provider = { request: vi.fn(async () => [address]) };
  const wallet = { id: "io.metamask", name: "MetaMask", provider };
  const { connectInjected } = await import("./wallet");
  expect(
    (await connectInjected(config, wallet, address)).address.toLowerCase(),
  ).toBe(address);
  expect(provider.request).toHaveBeenCalledWith({
    method: "eth_accounts",
    params: [],
  });
  expect(provider.request.mock.calls).toHaveLength(1);
  provider.request.mockResolvedValue([
    "0x9876543210abcdef1234567890abcdef12345678",
  ]);
  await expect(connectInjected(config, wallet, address)).rejects.toThrow(
    "Wallet account changed",
  );
});
it("restores only the saved provider and verifies accounts without opening a prompt", async () => {
  const window = browser();
  const request = vi.fn(async ({ method }: { method: string }) =>
    method === "eth_accounts" ? [address] : "0x2105",
  );
  window.addEventListener("eip6963:requestProvider", () =>
    window.dispatchEvent(
      new CustomEvent("eip6963:announceProvider", {
        detail: {
          info: { rdns: "io.metamask", name: "MetaMask" },
          provider: { request },
        },
      }),
    ),
  );
  vi.mocked(localStorage.getItem).mockReturnValue(
    JSON.stringify({
      address,
      kind: "injected",
      providerId: "io.metamask",
      chainId: config.chainId,
      deploymentId: config.deploymentId,
    }),
  );
  const { restoreWallet } = await import("./wallet-connection");
  expect((await restoreWallet(config))?.providerId).toBe("io.metamask");
  expect(request.mock.calls.map(([value]) => value.method)).not.toContain(
    "eth_requestAccounts",
  );
});
