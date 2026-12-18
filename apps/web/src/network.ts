import { en } from "../../shared/i18n/core";
import type { Config } from "./types";
import { appShell } from "./platform/shell";

export const hostedWalletOrigin = "https://app.sealpool.app";

/** The installed app's origin belongs to this device. Build a URL locally
 * for the recipient. No request is made and link contents stay in the hash.
 * On the web, keep the user's chosen host (including self-hosted mirrors). */
export function shareBase(base: string) {
  const url = new URL(base);
  return appShell ||
    url.protocol === "tauri:" ||
    url.hostname === "tauri.localhost"
    ? new URL(hostedWalletOrigin)
    : url;
}

/** Sandbox routing is independent of live deployment availability. */
export function sandboxPathForChain(_chainId: number) {
  return "/sandbox?network=ethereum";
}

export function networkName(config: Config | null): string {
  if (!config) return en("Connecting…");
  if (config.preview) return en("Sandbox");
  const names: Record<number, string> = {
    1: "Ethereum",
    8453: "Base",
    11155111: "Sepolia",
    84532: "Base Sepolia",
    31337: "Ethereum",
  };
  const name =
    names[config.fork?.chainId ?? config.chainId] || config.chainName;
  return config.local ? en`Localhost · ${name}` : name;
}

/**
 * Whether a link's path opens the app: the root, or /app, which older links
 * name and which opens the same app.
 */
export const appLinkPath = (pathname: string) =>
  pathname === "/" || pathname === "/app";

/**
 * The address the first page load moves to, if any. Only explicit
 * sandbox/demo links enter the disconnected Ethereum demo. The app lives at
 * "/": an /app address moves there with its query and fragment unchanged, in
 * the browser, so a fragment's secrets never reach a server.
 */
export function initialAppPath(pathname: string, search: string, hash: string) {
  if (/^\/sandbox\/?$/.test(pathname) || hash.startsWith("#demo-request=")) {
    const params = new URLSearchParams(search);
    params.set("network", "ethereum");
    params.delete("deployment");
    const target = "/sandbox?" + params + hash;
    return target === pathname + search + hash ? undefined : target;
  }
  return /^\/app\/?$/.test(pathname) ? "/" + search + hash : undefined;
}
