import { useEffect, useState } from "react";
import { appShell } from "./platform/shell";

/**
 * Connectivity is a hint; successful requests still determine data freshness.
 *
 * `navigator.onLine` only knows whether a network interface is up: on a Wi-Fi
 * with no working internet it stays true while every request fails. So a failed
 * image, script or stylesheet also prompts a check of our own, a request for
 * this page that skips the cache. While offline the check repeats, and when it
 * succeeds the images that failed are loaded again.
 */
const RECHECK_MS = 10_000;
const PROBE_MS = 5_000;
let online = typeof navigator === "undefined" || navigator.onLine !== false;
const listeners = new Set<(value: boolean) => void>();
let started = false;
let checking: Promise<void> | undefined;
let recheck: ReturnType<typeof setInterval> | undefined;
let hosts: string[] = [];

/** The servers this deployment already uses. An installed app serves its own pages, so only
 * these can show that its network works. */
export function setConnectivityHosts(urls: string[]) {
  hosts = urls;
}

function set(value: boolean) {
  if (value === online) return;
  online = value;
  document.documentElement.toggleAttribute("data-offline", !value);
  if (value) retryFailedImages();
  if (!value && !recheck) recheck = setInterval(() => void check(), RECHECK_MS);
  if (value && recheck) {
    clearInterval(recheck);
    recheck = undefined;
  }
  for (const listener of listeners) listener(value);
}

function check() {
  if (navigator.onLine === false) {
    set(false);
    return Promise.resolve();
  }
  const probe = (url: string, mode?: RequestMode) =>
    fetch(url, {
      method: "HEAD",
      cache: "no-store",
      mode,
      signal: AbortSignal.timeout(PROBE_MS),
    });
  checking ??= (
    appShell && hosts.length
      ? Promise.any(hosts.map((url) => probe(url, "no-cors")))
      : probe(location.href)
  )
    // Any answer, even an error status, means the network is there.
    .then(() => set(true))
    .catch(() => set(false))
    .finally(() => {
      checking = undefined;
    });
  return checking;
}

/** Asked after every chain server failed: whether the internet is there at all. */
export async function internetAvailable() {
  start();
  await check();
  return online;
}

/** A failed image would show the browser's broken-image icon; hide it instead. */
function retryFailedImages() {
  for (const image of document.querySelectorAll<HTMLImageElement>(
    "img[data-load-failed]",
  )) {
    image.removeAttribute("data-load-failed");
    const source = image.getAttribute("src");
    if (source) image.src = source;
  }
}

function start() {
  if (started || typeof window === "undefined") return;
  started = true;
  document.documentElement.toggleAttribute("data-offline", !online);
  if (!online) recheck = setInterval(() => void check(), RECHECK_MS);
  window.addEventListener("offline", () => set(false));
  window.addEventListener("online", () => void check());
  // Resource errors do not bubble, so listen in the capture phase.
  window.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement)
        target.setAttribute("data-load-failed", "");
      if (
        target instanceof HTMLImageElement ||
        target instanceof HTMLScriptElement ||
        target instanceof HTMLLinkElement
      )
        void check();
    },
    true,
  );
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !online) void check();
  });
}

export function useOnlineStatus() {
  const [value, setValue] = useState(online);
  useEffect(() => {
    start();
    listeners.add(setValue);
    setValue(online);
    return () => {
      listeners.delete(setValue);
    };
  }, []);
  return value;
}
