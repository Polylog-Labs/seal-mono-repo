import { en } from "../../shared/i18n/core";
import type { AccountVault, Config, Session } from "./types";

export const OTHER_TAB_BUSY = en(
  "The other tab is saving or submitting. Finish there, then open this account here.",
);

/** Ask the holding tab once. The form that requested the unlock owns its error. */
export async function withAccountHandoff<T>(
  id: string,
  claim: (id: string) => Promise<boolean>,
  attempt: () => Promise<T>,
) {
  try {
    return await attempt();
  } catch (failure) {
    if (!(failure instanceof Error && failure.message.includes("another tab")))
      throw failure;
    if (!(await claim(id))) throw new Error(OTHER_TAB_BUSY);
    return attempt();
  }
}

export type AccountAccessState =
  /** No account on this device yet: create one or restore a file. */
  | "closed"
  /** Saved accounts exist and need their device password. */
  | "locked"
  | "opening-local"
  | "ready"
  | "storage-error"
  | "in-use-elsewhere";
const selectedKey = (config: Config) =>
  `seal:active-account:v1:${config.chainId}:${config.deploymentId}`;

/** Public navigation metadata only: which account this network opened last. */
export function rememberAccount(
  config: Config,
  session: Pick<Session, "address" | "name"> & Partial<Pick<Session, "vault">>,
) {
  try {
    localStorage.setItem(
      selectedKey(config),
      JSON.stringify({
        address: session.address,
        name: session.name,
        kind: session.vault?.access?.kind,
      }),
    );
  } catch {
    // Public convenience metadata cannot invalidate an already open account.
  }
}
export function selectedAccount(config: Config): {
  address: string;
  name: string;
  kind?: NonNullable<AccountVault["access"]>["kind"];
} | null {
  try {
    const saved = JSON.parse(
      localStorage.getItem(selectedKey(config)) || "null",
    );
    if (saved && /^0x[\da-f]{40}$/i.test(saved.address))
      return {
        address: saved.address,
        name: typeof saved.name === "string" ? saved.name : "My account",
        ...(saved.kind === "private" ? { kind: saved.kind } : {}),
      };
  } catch {
    /* Optional public navigation metadata. */
  }
  return null;
}

/** A UI timeout never cancels or duplicates an outstanding extension request. */
const permissions = new WeakMap<object, Promise<unknown>>();
export function requestWalletPermission(
  provider: object,
  request: () => Promise<unknown>,
) {
  const previous = permissions.get(provider);
  if (previous) return previous;
  const pending = Promise.resolve().then(request);
  permissions.set(provider, pending);
  void pending
    .finally(() => {
      if (permissions.get(provider) === pending) permissions.delete(provider);
    })
    .catch(() => {});
  return pending;
}
export function boundedWalletRead<T>(
  read: Promise<T>,
  milliseconds = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            "Wallet is not responding. Your saved account remains available.",
          ),
        ),
      milliseconds,
    );
    read.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
