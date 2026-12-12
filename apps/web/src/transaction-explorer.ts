import { t } from "../../shared/i18n/core";

const explorers: Record<number, { url: string; name: string }> = {
  1: { url: "https://etherscan.io", name: "Etherscan" },
  11155111: { url: "https://sepolia.etherscan.io", name: "Etherscan" },
  8453: { url: "https://basescan.org", name: "Basescan" },
  84532: { url: "https://sepolia.basescan.org", name: "Basescan" },
};

export function addressExplorerUrl(chainId: number, address: string) {
  const explorer = explorers[chainId];
  return explorer && /^0x[0-9a-f]{40}$/i.test(address)
    ? `${explorer.url}/address/${address}`
    : undefined;
}

export function transactionExplorerUrl(chainId?: number, hash?: string) {
  const explorer = chainId === undefined ? undefined : explorers[chainId];
  return explorer && hash && /^0x[0-9a-f]{64}$/i.test(hash)
    ? `${explorer.url}/tx/${hash}`
    : undefined;
}

/**
 * A list row's link to its transaction on the deployment's explorer, named for whoever can't see
 * the icon: "Deposit 0x1234ab…cdef12 on Etherscan". None off the known networks.
 */
export function transactionLink(
  chainId: number | undefined,
  hash: string | undefined,
  what: string,
): { href: string; label: string } | undefined {
  const href = transactionExplorerUrl(chainId, hash);
  if (!href || !hash) return undefined;
  return {
    href,
    label: t("{what} {hash} on {explorer}", {
      what,
      hash: `${hash.slice(0, 8)}…${hash.slice(-6)}`,
      explorer: explorers[chainId!].name,
    }),
  };
}
