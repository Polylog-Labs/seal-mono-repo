import { proofRunning } from "./proof-activity";

/**
 * A tab opened before a deploy still asks for code files by their old names, and the new deploy no
 * longer serves them: whatever needed one (a panel, a dialog) silently never opens. Vite reports
 * the failed load as `vite:preloadError`; reload once so the tab runs the current release. First
 * this tab drops its open account, and the unlock worker and the other tabs stop handing theirs
 * over (account-session.ts): the new release asks for the device password even if its code claims
 * to be this build. At most once a minute, so a file that is still missing after the reload can't
 * start a loop.
 */
const KEY = "seal:reloaded-for-release";
const MIN_GAP_MS = 60_000;

export function reloadOnStaleRelease(
  target: Pick<Window, "addEventListener"> & {
    location: Pick<Location, "reload">;
  } = window,
  storage: Pick<Storage, "getItem" | "setItem"> = sessionStorage,
  now: () => number = Date.now,
  // Loaded on demand: main.tsx imports this file, and a static import would pull the account code
  // into the entry chunk, where the production bundle's chunk order breaks (a blank page). A tab
  // that unlocked has the module loaded already, so this needs no file from the server.
  beforeReload: () => Promise<unknown> = () =>
    import("./account-session").then((session) =>
      session.closeHandoverForRelease(),
    ),
) {
  target.addEventListener("vite:preloadError", (event) => {
    // A background import can fail during a proof. Leave the error to its caller and let
    // the next failed import retry the reload once the account is no longer proving.
    if (proofRunning()) return;
    let last = 0;
    try {
      last = Number(storage.getItem(KEY) ?? 0);
    } catch {
      /* No storage: still reload, guarded by nothing but this tab's lifetime. */
    }
    if (now() - last < MIN_GAP_MS) return;
    try {
      storage.setItem(KEY, String(now()));
    } catch {
      /* Nothing kept. */
    }
    event.preventDefault();
    // Reload even if the handover could not be closed: the account was dropped in this tab first.
    void beforeReload()
      .catch(() => undefined)
      .then(() => target.location.reload());
  });
}

/** How long a page must have been away before a resume checks for a new release. */
export const RESUME_CHECK_AFTER_MS = 5 * 60_000;

/** The `seal-build` of an index.html (vite.config.ts's build identity), if it names one. */
export function releaseOf(html: string): string | undefined {
  const tag = html.match(/<meta\b[^>]*\bname="seal-build"[^>]*>/)?.[0];
  return tag?.match(/\bcontent="([\w.-]{1,64})"/)?.[1];
}

/**
 * iOS keeps a Home Screen web app's page suspended and resumes it without loading anything, so
 * it can run an old release for days. When the page comes back after `RESUME_CHECK_AFTER_MS`
 * away, it reads the live index.html and, if that is another release, reloads into it: the same
 * way as above (the account dropped first, at most once a minute), and never while a proof runs.
 * Shorter absences, such as a trip to the wallet app to sign, never reload.
 */
export function reloadOnResumeIntoNewRelease(
  target: Pick<Document, "addEventListener" | "visibilityState"> & {
    reload: () => void;
    release: () => string | null | undefined;
  } = {
    addEventListener: document.addEventListener.bind(document),
    get visibilityState() {
      return document.visibilityState;
    },
    reload: () => location.reload(),
    release: () =>
      document
        .querySelector('meta[name="seal-build"]')
        ?.getAttribute("content"),
  },
  busy: () => boolean = proofRunning,
  live: () => Promise<string> = () =>
    fetch("/", { cache: "no-store", credentials: "same-origin" }).then(
      (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      },
    ),
  storage: Pick<Storage, "getItem" | "setItem"> = sessionStorage,
  now: () => number = Date.now,
  beforeReload: () => Promise<unknown> = () =>
    import("./account-session").then((session) =>
      session.closeHandoverForRelease(),
    ),
) {
  const current = target.release();
  // The development server names no release.
  if (!current) return;
  let hiddenAt: number | undefined;
  let checking = false;
  target.addEventListener("visibilitychange", () => {
    if (target.visibilityState === "hidden") {
      hiddenAt = now();
      return;
    }
    const away = hiddenAt === undefined ? 0 : now() - hiddenAt;
    hiddenAt = undefined;
    if (away < RESUME_CHECK_AFTER_MS || checking) return;
    checking = true;
    void live()
      .then(async (html) => {
        const next = releaseOf(html);
        if (!next || next === current || busy()) return;
        let last = 0;
        try {
          last = Number(storage.getItem(KEY) ?? 0);
        } catch {
          /* No storage: guarded by this page's lifetime only. */
        }
        if (now() - last < MIN_GAP_MS) return;
        try {
          storage.setItem(KEY, String(now()));
        } catch {
          /* Nothing kept. */
        }
        await beforeReload().catch(() => undefined);
        target.reload();
      })
      // Offline, or the server is down: the page stays as it is.
      .catch(() => undefined)
      .finally(() => {
        checking = false;
      });
  });
}
