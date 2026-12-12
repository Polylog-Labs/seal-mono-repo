// Keep public connection preferences independent of wallet/RPC implementations
// so entering sandbox mode can disconnect without loading the live account app.
export const WALLET_CONNECTION_KEY = "seal:wallet-connection";

export function forgetWallet() {
  try {
    localStorage.removeItem(WALLET_CONNECTION_KEY);
  } catch {
    /* Optional connection cache. */
  }
}
