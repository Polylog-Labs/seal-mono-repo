import { en } from "../../shared/i18n/core";
import { useSyncExternalStore } from "react";
import type * as providers from "ethers";

export type InjectedProvider = providers.Eip1193Provider & {
  on?: (event: string, cb: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, cb: (...args: unknown[]) => void) => void;
  isMetaMask?: boolean;
  isRabby?: boolean;
};
export type InjectedWallet = {
  id: string;
  name: string;
  provider: InjectedProvider;
};
declare global {
  interface Window {
    ethereum?: InjectedProvider;
  }
}

let wallets: InjectedWallet[] = [];
const listeners = new Set<() => void>();
let started = false;
const empty: InjectedWallet[] = [];
function emit() {
  for (const listener of listeners) listener();
}
function announce(event: Event) {
  const detail = (event as CustomEvent).detail;
  if (
    !detail ||
    typeof detail.provider?.request !== "function" ||
    typeof detail.info?.rdns !== "string" ||
    typeof detail.info?.name !== "string"
  )
    return;
  const id = detail.info.rdns.slice(0, 160);
  // Names/icons from extensions are untrusted. Render names as text; don't
  // render announced SVGs or remote icons inside the wallet chooser.
  if (
    wallets.some(
      (wallet) => wallet.provider === detail.provider && wallet.id !== "legacy",
    )
  )
    return;
  if (wallets.some((wallet) => wallet.id === id)) return;
  wallets = [
    ...wallets.filter((wallet) => wallet.id !== "legacy"),
    {
      id,
      name: detail.info.name.slice(0, 60),
      provider: detail.provider,
    },
  ];
  emit();
}
export function discoverWallets() {
  if (typeof window === "undefined") return empty;
  if (!started) {
    started = true;
    window.addEventListener("eip6963:announceProvider", announce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  }
  if (!wallets.length && window.ethereum) {
    wallets = [
      {
        id: "legacy",
        name: window.ethereum.isRabby
          ? "Rabby"
          : window.ethereum.isMetaMask
            ? "MetaMask"
            : en("Browser wallet"),
        provider: window.ethereum,
      },
    ];
    emit();
  }
  return wallets;
}
export function selectedInjectedWallet(id?: string) {
  const found = discoverWallets();
  if (id && id !== "legacy") return found.find((wallet) => wallet.id === id);
  return (
    found.find((wallet) => wallet.provider === window.ethereum) ||
    (found.length === 1 ? found[0] : undefined)
  );
}
export async function restoreInjectedWallet(id?: string) {
  const found = selectedInjectedWallet(id);
  if (found) return found;
  return new Promise<InjectedWallet | undefined>((resolve) => {
    const check = () => {
      const wallet = selectedInjectedWallet(id);
      if (wallet) finish(wallet);
    };
    const finish = (wallet?: InjectedWallet) => {
      clearTimeout(timer);
      listeners.delete(check);
      resolve(wallet);
    };
    const timer = setTimeout(() => finish(selectedInjectedWallet(id)), 800);
    listeners.add(check);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  discoverWallets();
  // Some extensions inject after React mounts.
  const timer = setTimeout(() => {
    discoverWallets();
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  }, 500);
  return () => {
    listeners.delete(listener);
    clearTimeout(timer);
  };
}
export function useInjectedWallets() {
  return useSyncExternalStore(
    subscribe,
    () => wallets,
    () => empty,
  );
}
