import type { BrowserContext } from "@playwright/test";
import { getBytes, isHexString, toQuantity, type BaseWallet } from "ethers";
import { environment, rpc } from "./environment";

/**
 * A browser wallet that really signs and sends: an EIP-1193 provider in the page, answered in
 * Node by `wallet` against the local Anvil chain. Reads go to the chain as a wallet's own node
 * would answer them; signatures and transactions are made with the wallet's key. Nothing is
 * stubbed, so what the app asks the wallet for is exactly what reaches the chain.
 */
export async function chainWallet(
  context: BrowserContext,
  wallet: BaseWallet,
  name = "Test wallet",
  chainId = environment.config.chainId,
) {
  const signer = wallet.connect(rpc);
  const requests: string[] = [];
  const typedData: any[] = [];
  const sent: string[] = [];
  let id = 0;
  const forward = async (method: string, params: unknown[]) => {
    const response = await fetch(environment.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const body = await response.json();
    return body.error ? { error: body.error } : { result: body.result };
  };
  await context.exposeFunction(
    "chainWalletRequest",
    async ({ method, params = [] }: { method: string; params?: any[] }) => {
      requests.push(method);
      try {
        switch (method) {
          case "eth_accounts":
          case "eth_requestAccounts":
            return { result: [wallet.address] };
          case "eth_chainId":
            return { result: toQuantity(chainId) };
          case "net_version":
            return { result: String(chainId) };
          case "wallet_switchEthereumChain":
            if (Number(params[0]?.chainId) !== environment.config.chainId)
              return {
                error: { code: 4902, message: "Only the local chain is known" },
              };
            chainId = environment.config.chainId;
            return { result: null };
          case "wallet_addEthereumChain":
            return { result: null };
          case "wallet_requestPermissions":
          case "wallet_getPermissions":
            return { result: [{ parentCapability: "eth_accounts" }] };
          case "personal_sign": {
            const [message] = params;
            return {
              result: await wallet.signMessage(
                isHexString(message) ? getBytes(message) : message,
              ),
            };
          }
          case "eth_signTypedData_v4": {
            const data =
              typeof params[1] === "string" ? JSON.parse(params[1]) : params[1];
            typedData.push(data);
            const { EIP712Domain: _domain, ...types } = data.types;
            return {
              result: await wallet.signTypedData(
                data.domain,
                types,
                data.message,
              ),
            };
          }
          case "eth_sendTransaction": {
            const [tx] = params;
            const response = await signer.sendTransaction({
              to: tx.to,
              data: tx.data ?? tx.input,
              value: tx.value ? BigInt(tx.value) : 0n,
              ...(tx.gas ? { gasLimit: BigInt(tx.gas) } : {}),
            });
            sent.push(response.hash);
            return { result: response.hash };
          }
          default:
            return forward(method, params);
        }
      } catch (error) {
        return {
          error: {
            code: (error as any).code === "ACTION_REJECTED" ? 4001 : -32603,
            message: (error as Error).message,
            data: (error as any).data,
          },
        };
      }
    },
  );
  await context.addInitScript((name) => {
    const listeners = new Map<string, Set<(value: unknown) => void>>();
    const provider = {
      isMetaMask: true,
      async request(args: { method: string; params?: unknown[] }) {
        const answer = await (window as any).chainWalletRequest(args);
        if (answer.error)
          throw Object.assign(new Error(answer.error.message), answer.error);
        return answer.result;
      },
      on(event: string, callback: (value: unknown) => void) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(callback);
      },
      removeListener(event: string, callback: (value: unknown) => void) {
        listeners.get(event)?.delete(callback);
      },
    };
    Object.defineProperty(window, "ethereum", { value: provider });
    const announce = () =>
      window.dispatchEvent(
        new CustomEvent("eip6963:announceProvider", {
          detail: {
            info: { rdns: "test.seal.chain-wallet", name, uuid: "1", icon: "" },
            provider,
          },
        }),
      );
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
  }, name);
  return {
    address: wallet.address,
    /** Every method the app asked the wallet for, in order. */
    requests,
    /** Every EIP-712 payload the wallet signed. */
    typedData,
    /** Hashes of the transactions the wallet sent. */
    sent,
  };
}
