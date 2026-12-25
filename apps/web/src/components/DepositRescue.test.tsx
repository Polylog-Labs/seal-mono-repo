import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BrowserProvider,
  JsonRpcSigner,
  ZeroHash,
  getAddress,
  toBeHex,
  toQuantity,
  verifyTypedData,
  type TransactionRequest,
} from "ethers";
import {
  DEPOSIT_ADDRESS_FACTORY,
  DEPOSIT_RESCUE_TYPES,
  depositRescueDomain,
  encodeDepositSweep,
  type DepositAddress,
} from "@seal-pool/sdk";
import mock from "../../test-support/sepolia-config.json";
import { phraseFromEntropy, vaultKeysFromPhrase } from "../account-root";
import { validateConfig } from "../config";
import {
  depositFactories,
  exchangeDepositDeriver,
  exchangeDepositFees,
} from "../exchange-deposit";
import { accountRpc } from "../rpc";
import type { AccountVault, Config } from "../types";
import { DepositRescue, reviewOrSend } from "./DepositRescue";

vi.mock("../rpc", async (original) => ({
  ...(await original<typeof import("../rpc")>()),
  accountRpc: vi.fn(),
}));

const config = validateConfig(mock);
const position = config.walletDeployment!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;

describe("deposit recovery", () => {
  const render = (Rescue: typeof DepositRescue) =>
    renderToStaticMarkup(
      <Rescue config={config} vault={{} as AccountVault} position={position} />,
    );

  it("asks where the funds arrived and says which addresses another network can recover", () => {
    const html = render(DepositRescue);
    expect(html).toContain("Network where it arrived");
    expect(html).toMatch(
      new RegExp(
        `<option value="home" selected="">${config.chainName}, where this address was issued</option>`,
      ),
    );
    expect(html).toContain(
      '<option value="wallet">Another network: the one your wallet is on</option>',
    );
    expect(html).toContain(
      "On another network, recovery needs the deposit-address contract at the same address there. The asset the address was issued for goes into your private balance on that network when its pool takes that asset, and needs no destination. Other tokens can be recovered only from addresses of the newer contract.",
    );
    expect(html).toContain("Review recovery");
  });

  it("offers no other network in the app, whose wallet stays on the account's", async () => {
    vi.resetModules();
    vi.doMock("../platform/shell", () => ({
      appShell: true,
      iPhoneApp: () => false,
    }));
    try {
      const html = render((await import("./DepositRescue")).DepositRescue);
      expect(html).toContain("Review recovery");
      expect(html).not.toContain("Another network");
      expect(html).not.toContain("On another network");
    } finally {
      vi.doUnmock("../platform/shell");
      vi.resetModules();
    }
  });
});

describe("reviewing and sending a rescue", () => {
  const home = config.chainId;
  const away = 42_161;
  const token = getAddress(toBeHex(0x0bad, 20));
  const to = getAddress(toBeHex(0x7e57, 20));
  const [factory] = depositFactories(config);
  /** The catalog: the account's deployment, and one on the other network with its own pool. */
  const awayPool = getAddress(toBeHex(0x9002, 20));
  const catalog: Config[] = [
    config,
    {
      ...config,
      chainId: away,
      sealPool: { ...config.sealPool!, pool: awayPool },
    },
  ];
  /** The pool the factory names on each network; on any other it names the other network's. */
  const poolOn = (chainId: number) =>
    chainId === home ? config.sealPool!.pool : awayPool;
  let vault: AccountVault;
  let deposit: DepositAddress;

  beforeEach(async () => {
    const { keys } = await vaultKeysFromPhrase(
      phraseFromEntropy(new Uint8Array(32).fill(7)),
    );
    vault = { keys } as AccountVault;
    const derive = await exchangeDepositDeriver(
      config,
      vault,
      position,
      exchangeDepositFees(position)!,
      { recover: factory },
    );
    deposit = await derive(0);
    vi.mocked(accountRpc).mockReturnValue(
      network({ chainId: home }) as unknown as ReturnType<typeof accountRpc>,
    );
  });

  /** ethers' own provider over a wallet or node on `state.chainId`, which can change. */
  function network(state: { chainId: number }) {
    return new BrowserProvider(
      {
        request: async ({ method, params }) => {
          switch (method) {
            case "eth_chainId":
              return toQuantity(state.chainId);
            case "eth_getBlockByNumber":
              return {
                hash: ZeroHash,
                parentHash: ZeroHash,
                number: "0x7",
                timestamp: toQuantity(1_900_000_000),
                nonce: "0x0000000000000000",
                difficulty: "0x0",
                gasLimit: "0x0",
                gasUsed: "0x0",
                miner: to,
                extraData: "0x",
                transactions: [],
              };
            case "eth_getCode":
              return getAddress((params as string[])[0]) === factory
                ? "0x6080"
                : "0x";
            case "eth_call":
              if (
                (params as [{ data: string }])[0].data ===
                DEPOSIT_ADDRESS_FACTORY.encodeFunctionData("pool")
              )
                return DEPOSIT_ADDRESS_FACTORY.encodeFunctionResult("pool", [
                  poolOn(state.chainId),
                ]);
              return (params as [{ data: string }])[0].data.startsWith(
                DEPOSIT_ADDRESS_FACTORY.getFunction("sweep")!.selector,
              )
                ? DEPOSIT_ADDRESS_FACTORY.encodeFunctionResult("sweep", [
                    deposit.address,
                    5n,
                    ZeroHash,
                    5n,
                  ])
                : DEPOSIT_ADDRESS_FACTORY.encodeFunctionResult("rescue", [
                    deposit.address,
                    5n,
                  ]);
            default:
              throw new Error(`Unexpected ${method}`);
          }
        },
      },
      "any",
    );
  }

  /** A connected wallet on `chainId`, and one press of the button on `where`. */
  function connected(
    where: "home" | "wallet",
    chainId: number,
    fields: { token?: string; destination?: string } = {},
    { deployments }: { deployments?: readonly Config[] } = {
      deployments: catalog,
    },
  ) {
    const state = { chainId };
    const signer = new JsonRpcSigner(network(state), to);
    const send = vi
      .spyOn(signer, "sendTransaction")
      .mockResolvedValue({ hash: "0x5e17", wait: async () => null } as never);
    const press = (quote?: Parameters<typeof reviewOrSend>[3]) =>
      reviewOrSend(
        { config, vault, position, signer, deployments },
        {
          source: deposit.address,
          token: fields.token ?? token,
          destination: fields.destination ?? to,
          network: where,
        },
        0,
        quote,
      );
    const review = async () => {
      const result = await press();
      if (!("quote" in result)) throw new Error("Sent without a review");
      return result.quote;
    };
    return { state, send, press, review };
  }

  it("needs a wallet to read another network", async () => {
    await expect(
      reviewOrSend(
        { config, vault, position },
        { source: deposit.address, token, destination: to, network: "wallet" },
        0,
      ),
    ).rejects.toThrow(
      "Connect a wallet on the network where the funds arrived.",
    );
  });

  it("refuses the account's network as another one, and sees the switch at once", async () => {
    const { state, review } = connected("wallet", home);
    await expect(review()).rejects.toThrow(
      `Your wallet is on ${config.chainName}. Switch it to the network where the funds arrived, or choose ${config.chainName}.`,
    );
    state.chainId = away;
    expect(await review()).toEqual({
      kind: "rescue",
      source: deposit.address,
      token,
      to,
      amount: 5n,
      nonce: 0n,
      chainId: BigInt(away),
    });
  });

  it("sends the reviewed rescue, signed for the wallet's network", async () => {
    const { send, press, review } = connected("wallet", away);
    const quote = await review();
    expect(send).not.toHaveBeenCalled();
    expect(await press(quote)).toEqual({ hash: "0x5e17", kind: "rescue" });
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][0] as TransactionRequest;
    expect(sent).toMatchObject({ chainId: BigInt(away), to: factory });
    const [, request, signature] = DEPOSIT_ADDRESS_FACTORY.decodeFunctionData(
      "rescue",
      sent.data!,
    );
    expect(request.toObject()).toMatchObject({ token, to, fee: 0n, nonce: 0n });
    expect(
      verifyTypedData(
        depositRescueDomain(BigInt(away), deposit.address),
        DEPOSIT_RESCUE_TYPES,
        request.toObject(),
        signature,
      ),
    ).toBe(deposit.terms.rescuer);
  });

  it("reviews again instead of sending when the wallet changed network", async () => {
    const { state, send, press, review } = connected("wallet", away);
    const quote = await review();
    state.chainId = 10;
    expect(await press(quote)).toEqual({ quote: { ...quote, chainId: 10n } });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends on the account's network only from a wallet that is on it", async () => {
    const { state, send, press, review } = connected("home", away);
    const quote = await review();
    expect(quote.chainId).toBe(BigInt(home));
    await expect(press(quote)).rejects.toThrow(
      "Switch the connected wallet to the recovery network.",
    );
    expect(send).not.toHaveBeenCalled();
    state.chainId = home;
    expect(await press(quote)).toEqual({ hash: "0x5e17", kind: "rescue" });
    expect(send.mock.calls[0][0]).toMatchObject({ chainId: BigInt(home) });
  });

  it("sweeps the address's own asset into the pool on another network, with no destination", async () => {
    const { send, press, review } = connected("wallet", away, {
      token: deposit.token,
      destination: "",
    });
    const quote = await review();
    expect(quote).toEqual({
      kind: "sweep",
      source: deposit.address,
      token: getAddress(deposit.token),
      amount: 5n,
      chainId: BigInt(away),
    });
    expect(send).not.toHaveBeenCalled();
    expect(await press(quote)).toEqual({ hash: "0x5e17", kind: "sweep" });
    expect(send.mock.calls[0][0]).toMatchObject({
      chainId: BigInt(away),
      to: factory,
      data: encodeDepositSweep(deposit.terms, 0n),
    });
  });

  it("offers no sweep into a pool the app doesn't list", async () => {
    const own = { token: deposit.token, destination: "" };
    // The factory there names a pool the catalog lists on another network only.
    const { send, review } = connected("wallet", 10, own);
    await expect(review()).rejects.toThrow(
      "The deposit-address contract on chain 10 sweeps into a pool this app doesn’t list, so the app can’t sweep there.",
    );
    // Without the catalog only the account's own deployment is known.
    await expect(connected("wallet", away, own, {}).review()).rejects.toThrow(
      `The deposit-address contract on chain ${away} sweeps into a pool this app doesn’t list, so the app can’t sweep there.`,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("asks where another token goes on another network", async () => {
    const { review } = connected("wallet", away, { destination: "" });
    await expect(review()).rejects.toThrow(
      "Choose a wallet address that can receive this asset.",
    );
  });
});
