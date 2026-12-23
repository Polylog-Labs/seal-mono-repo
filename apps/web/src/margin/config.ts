import { getAddress } from "ethers/address";
import { marginDecimals, marginNetwork } from "../../../shared/margin-markets";
import type { Config } from "../types";

export function marketFor(config: Config) {
  return marginNetwork(
    config.local && config.fork
      ? (config.fork.chainId ?? config.chainId)
      : config.chainId,
  );
}

/** Only the selected deployment file can enable this feature. The app also
 * checks the code and immutable dependencies before using each adapter. */
export function validateMarginDeployments(config: Config, used: Set<string>) {
  const seal = config.sealPool!;
  const list = seal.marginAdapters!;
  const network = marketFor(config);
  const fail = (): never => {
    throw new Error("Invalid margin deployment.");
  };
  if (
    !network ||
    config.preview ||
    !Array.isArray(list) ||
    seal.aavePool?.toLowerCase() !== network.aave.toLowerCase() ||
    seal.weth?.toLowerCase() !== network.WETH.toLowerCase()
  )
    return fail();
  for (const symbol of ["WETH", "USDC", "wstETH"] as const) {
    if (
      !seal.positions.some(
        (p) =>
          p.symbol === symbol &&
          p.mode === "idle" &&
          p.decimals === marginDecimals(symbol) &&
          p.token.toLowerCase() === network[symbol].toLowerCase(),
      )
    )
      fail();
  }
  let open = false;
  for (const entry of list) {
    if (
      !entry ||
      typeof entry.open !== "boolean" ||
      (open && entry.open) ||
      !Number.isSafeInteger(entry.fromBlock) ||
      entry.fromBlock < seal.deploymentBlock ||
      !Array.isArray(entry.creationTxs) ||
      entry.creationTxs.length !== 4 ||
      new Set(entry.creationTxs).size !== 4 ||
      entry.creationTxs.some(
        (hash) => typeof hash !== "string" || !/^0x[0-9a-f]{64}$/.test(hash),
      ) ||
      !entry.codeHashes ||
      typeof entry.codeHashes !== "object" ||
      Object.keys(entry.codeHashes).length !== (network.stake ? 8 : 6)
    )
      fail();
    open ||= entry.open;
    const roles = [
      entry.walletAdapter,
      entry.poolAdapter,
      entry.fees,
      entry.sponsor,
    ];
    if (
      new Set(roles).size !== roles.length ||
      roles.some((addr) => !Object.hasOwn(entry.codeHashes, addr))
    )
      fail();
    for (const [address, hash] of Object.entries(entry.codeHashes)) {
      if (
        !/^0x[0-9a-f]{40}$/i.test(address) ||
        !BigInt(address) ||
        getAddress(address) !== address ||
        used.has(address.toLowerCase()) ||
        typeof hash !== "string" ||
        !/^0x[0-9a-f]{64}$/.test(hash) ||
        !BigInt(hash)
      )
        fail();
      used.add(address.toLowerCase());
    }
  }
}
