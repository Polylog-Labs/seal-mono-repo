import * as ethersV6 from "ethers";
import { type BigNumberish, type Signer } from "ethers";
import * as providers from "ethers";
import { WrongNetworkError } from "@seal-pool/sdk/stark";

type Broadcast = (hash: string) => Promise<void>;
const transactionKey = (from: string, nonce: BigNumberish) =>
  `${from.toLowerCase()}:${ethersV6.getBigInt(nonce).toString()}`;

/** Observe the wallet's hash before ethers polls for the full transaction. */
export class WalletProvider extends providers.BrowserProvider {
  /** The deployment selected when the wallet was connected. */
  expectedChainId?: number;
  /** Its network's name, as the person knows it. */
  expectedChainName?: string;
  private broadcasts = new Map<string, Broadcast>();

  watchBroadcast(from: string, nonce: BigNumberish, broadcast: Broadcast) {
    const key = transactionKey(from, nonce);
    if (this.broadcasts.has(key))
      throw new Error("This wallet transaction is already being submitted.");
    this.broadcasts.set(key, broadcast);
    return () => this.broadcasts.delete(key);
  }

  override async send(method: string, params: Array<unknown>): Promise<any> {
    if (method === "eth_sendTransaction") params = await this.onNetwork(params);
    let result;
    try {
      result = await super.send(method, params);
    } catch (failure) {
      // MetaMask can list the connected account after adding a fork, but refuse its first
      // send because that account was never authorized on the newly added network.
      const error = failure as { error?: { code?: number }; code?: number };
      const from = (params?.[0] as { from?: string } | undefined)?.from;
      if (
        method !== "eth_sendTransaction" ||
        !this.expectedChainId ||
        !from ||
        (error.error?.code ?? error.code) !== 4100
      )
        throw failure;
      if (Number(await super.send("eth_chainId", [])) !== this.expectedChainId)
        throw failure;
      await super.send("wallet_requestPermissions", [{ eth_accounts: {} }]);
      const accounts: string[] = await super.send("eth_accounts", []);
      if (
        accounts[0]?.toLowerCase() !== from.toLowerCase() ||
        Number(await super.send("eth_chainId", [])) !== this.expectedChainId
      )
        throw new Error(
          "The funding account or network changed. Review the deposit again.",
        );
      // A 4100 refused the request before broadcast. Only the original, reviewed transaction
      // is presented again, and the wallet still requires the user's transaction confirmation.
      result = await super.send(method, params);
    }
    if (method === "eth_sendTransaction" && /^0x[0-9a-f]{64}$/i.test(result)) {
      const request = params[0] as { from?: string; nonce?: string };
      if (request.from && request.nonce !== undefined)
        await this.broadcasts.get(
          transactionKey(request.from, request.nonce),
        )?.(result);
    }
    return result;
  }

  /**
   * `params` of a transaction, naming the network it is for: its own `chainId`, else the
   * deployment's. The wallet's network is read right before the wallet is asked, so a transaction
   * prepared for one network is never asked for on another the wallet switched to since (one
   * network per site, shared by its tabs), and a wallet that switches after this read refuses it
   * by its `chainId`.
   */
  private async onNetwork(params: unknown[]) {
    const request = params?.[0] as { chainId?: BigNumberish } | undefined;
    const chainId =
      request?.chainId != null ? Number(request.chainId) : this.expectedChainId;
    if (!request || !chainId) return params;
    if (Number(await super.send("eth_chainId", [])) !== chainId) {
      if (chainId === this.expectedChainId && this.expectedChainName)
        throw new WrongNetworkError(
          `Switch your wallet to ${this.expectedChainName}.`,
        );
      throw new WrongNetworkError(
        "Switch your wallet to the network of this transaction.",
      );
    }
    return [
      { ...request, chainId: ethersV6.toQuantity(chainId) },
      ...params.slice(1),
    ];
  }
}

/** Keep ethers' normal receipt/replacement handling and never send a second call. */
export async function sendWalletTransaction(
  signer: Signer,
  request: providers.TransactionRequest,
  broadcast: Broadcast,
) {
  let observed = false;
  const notify: Broadcast = async (hash) => {
    if (observed) return;
    observed = true;
    await broadcast(hash);
  };
  const stop =
    signer.provider instanceof WalletProvider && request.nonce != null
      ? signer.provider.watchBroadcast(
          await signer.getAddress(),
          await request.nonce,
          notify,
        )
      : undefined;
  try {
    const tx = await signer.sendTransaction(request);
    await notify(tx.hash);
    return tx;
  } finally {
    stop?.();
  }
}
