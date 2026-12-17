import { importVaultKey, type AccountKdf } from "./account-file";
import { scopeAccountKeyCache } from "./account-key-cache";
import { appShell } from "./platform/shell";

/**
 * The unlocked account, kept until the person stops using SEAL, and only ever in memory.
 *
 * One clock decides: the last sign of the person (pointer, keys, scrolling, touch, focus) in any
 * tab of this site, kept in localStorage so every tab reads the same time. Work the person started
 * and is waiting on (a proof, a submission, a transaction: `startWork`) counts as a sign of them
 * until it ends, so the delay never runs out mid-action and starts again when it does. Once the
 * auto-lock delay passes with no sign of them, the unlock is over in every tab, whatever happens
 * next: the gap is checked before any new activity counts, on every load before anything is
 * handed over, and by each tab's timer.
 *
 * Where the unlock is kept, all of it memory that ends with the browser:
 * - In this page: the vault key as a non-extractable CryptoKey (the raw bytes an unlock produced
 *   are zeroed by the caller), and the device password's key that opens the other accounts.
 *   Leaving the page (a reload, a navigation, the back/forward cache) drops both.
 * - In the site's other open tabs: a new tab, or a reloaded one, asks them over a
 *   BroadcastChannel and receives the CryptoKey itself.
 * - In the unlock worker (public/unlock-worker.js): a service worker with no fetch handler and no
 *   cache, scoped to a path with no page so it controls none, that holds the CryptoKey in memory,
 *   so a reload of the only SEAL tab stays open. Every tab holding an unlock tells it every 15
 *   seconds, and when it leaves, which keeps it running; the browser ends it (and what it holds)
 *   about 30 seconds after the last SEAL tab closes, so the unlock outlives the last tab by that
 *   long. Where service workers are unavailable (private modes, some gateways), or can't take a
 *   CryptoKey (some Safari versions: the worker answers `unusable`, and this browser skips it from
 *   then on), a reload of the only tab asks for the password. Nothing waits on the worker: an
 *   unlock gives it the key in the background, and a page asking for one waits 300 ms at most,
 *   for the tabs and the worker together.
 *
 * Nothing that unlocks is written to disk: no key, wrapped key or ciphertext in IndexedDB,
 * localStorage or sessionStorage. After the browser quits or crashes the password is asked. Disk
 * holds only times and this tab's account address: the last activity, the last Lock, whether an
 * unlock may be open, and (in sessionStorage) which account this tab had open.
 *
 * Every handover is bound to this build (the `seal-build` tag Vite writes into index.html), as the
 * asking page reports it. That stops an honest new release from inheriting an open unlock: its
 * pages get nothing from the tabs or the worker, a worker of another build drops what it holds
 * when such a page reaches it, and a new build's worker starts empty. It can't stop code already
 * running in this origin, which can claim any build. So a stale tab, before it reloads into a new
 * release (stale-release.ts), drops its own unlock and the worker's, and every tab stops handing
 * its own over: the page that loads asks for the password even if it claims the old build.
 *
 * Lock ends the unlock everywhere at once: every tab and the worker are told, and a lock time in
 * localStorage voids any unlock from before it (a tab that was asleep checks it when it wakes).
 * The device password, and the key it derives, are never stored: after a reload, switching to
 * another account asks for the password once.
 */
const AUTO_LOCK = "seal:auto-lock-minutes";
export const AUTO_LOCK_CHOICES = [5, 15, 20, 30, 60] as const;
export const DEFAULT_AUTO_LOCK_MINUTES = 20;
/** The last sign of the person in any tab, in milliseconds. */
const ACTIVITY = "seal:last-activity:v1";
/** When Lock last ran, in any tab: an unlock from before it is void. */
const LOCKED_AT = "seal:locked-at:v1";
/** Set while some tab may hold an unlock: a new tab only asks then. */
const SHARED = "seal:unlock-shared:v1";
/** This tab's open account, by address (sessionStorage, nothing secret): a reload asks for it. */
const TAB_ACCOUNT = "seal:unlock-account:v1";
const CHANNEL = "seal:unlock";
const WORKER = "/unlock-worker.js";
/**
 * The worker's scope: a path no page is served from, so it controls no page and no request ever
 * passes through it (some browsers route a controlled page's requests through its worker even
 * without a fetch handler). Pages reach it by message only.
 */
const WORKER_SCOPE = "/unlock-worker/";
/** Where the unlock was kept on disk before it lived only in memory: deleted on every load. */
const LEGACY_DATABASE = "seal-account-unlock-v2";
const LEGACY_ENTRY = "seal:unlock:v2";
/** Activity writes the shared clock at most this often: each write wakes every other tab. */
const ACTIVITY_WRITE_MS = 5_000;
/** A last activity this far ahead of the clock is no sign of anyone: the clock moved, or the value was edited. */
const CLOCK_SKEW_MS = 5 * 60_000;
/**
 * How long a page waits for another tab or the unlock worker to hand over the unlock: one deadline
 * for both. Nothing else ever waits on the worker; an unlock never does.
 */
const SHARE_WAIT_MS = 300;
/** How long a hold in the background waits for the worker to install and answer. */
const WORKER_SETUP_MS = 10_000;
/**
 * The user agent whose unlock worker could not read a CryptoKey (some Safari versions): this
 * browser skips the worker until its user agent changes, and a reload of the only tab asks for
 * the password.
 */
const WORKER_UNUSABLE = "seal:unlock-worker-unusable:v1";
/** How often a tab holding an unlock gives it to the worker again, which keeps the worker running. */
const HOLD_EVERY_MS = 15_000;

/**
 * This build's identity: the `seal-build` meta tag Vite writes into index.html from the hashed
 * names of every file it built. The development server has none.
 */
function readBuild(): string {
  try {
    const value = document
      .querySelector('meta[name="seal-build"]')
      ?.getAttribute("content");
    if (value && /^[\w.-]{1,64}$/.test(value)) return value;
  } catch {
    /* No document: tests and workers. */
  }
  return "development";
}
export const BUILD = readBuild();

export function autoLockMinutes(): number {
  try {
    const saved = Number(localStorage.getItem(AUTO_LOCK));
    if ((AUTO_LOCK_CHOICES as readonly number[]).includes(saved)) return saved;
  } catch {
    /* Blocked storage keeps the default. */
  }
  return DEFAULT_AUTO_LOCK_MINUTES;
}
export function setAutoLockMinutes(minutes: number) {
  if (!(AUTO_LOCK_CHOICES as readonly number[]).includes(minutes))
    throw new Error("Choose one of the listed auto-lock delays.");
  localStorage.setItem(AUTO_LOCK, String(minutes));
}

const readNumber = (key: string) => {
  try {
    return Number(localStorage.getItem(key)) || 0;
  } catch {
    return 0;
  }
};
const readLocal = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const writeLocal = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* Blocked storage: this tab's memory still counts. */
  }
};

// ---------------------------------------------------------------------------------------------
// The last sign of the person.

/** This tab's last sign of the person, unthrottled. */
let seen = 0;
/** When this tab last wrote the shared clock. */
let written = 0;

/** The last sign of the person in any tab of this site. */
export function lastActivity(): number {
  return Math.max(readNumber(ACTIVITY), seen);
}
/** True once the auto-lock delay has passed with no sign of the person (or no record of one). */
export function idleExpired(now = Date.now()): boolean {
  const last = lastActivity();
  if (!last || last > now + CLOCK_SKEW_MS) return true;
  return now - last >= autoLockMinutes() * 60_000;
}
/**
 * A sign of the person. The gap since the last one is checked first: an unlock the delay already
 * ended stays ended, even though the person is back.
 */
export function recordActivity(now = Date.now(), force = false) {
  if (!force && now >= seen && now - seen < 1_000) return;
  prune(now);
  seen = Math.max(seen, now);
  if (!force && now >= written && now - written < ACTIVITY_WRITE_MS) return;
  written = now;
  writeLocal(ACTIVITY, String(now));
}

// ---------------------------------------------------------------------------------------------
// Work the person started and is waiting on.

/**
 * How often running work tells the shared clock the person is still here. Far inside the shortest
 * delay (5 minutes), even in a background tab whose timers the browser runs once a minute.
 */
const WORK_BEAT_MS = 15_000;
/**
 * Work still running after this long is stuck, not running: it no longer holds off the lock, and
 * its end doesn't count as a sign of the person.
 */
export const WORK_LIMIT_MS = 2 * 60 * 60_000;

/** When each piece of this tab's running work started. */
const work = new Map<object, number>();
let beat: ReturnType<typeof setInterval> | undefined;

/** True while this tab runs work the person started, begun less than `WORK_LIMIT_MS` ago. */
export function workRunning(now = Date.now()): boolean {
  for (const started of work.values())
    if (now - started < WORK_LIMIT_MS) return true;
  return false;
}

/**
 * Work the person started and is waiting on: proving, submitting, waiting for its own transaction
 * or the relayer's answer. While it runs it counts as activity, on the shared clock every tab and
 * the unlock worker read, so the auto-lock delay starts again from when it ends. It never brings
 * back an unlock that already ended (the gap is checked first, as for any activity), and Lock
 * still ends everything at once. Call the returned function when the work ends, however it ends;
 * a second call does nothing.
 */
export function startWork(now = Date.now()): () => void {
  const token = {};
  recordActivity(now, true);
  work.set(token, now);
  if (beat === undefined && typeof setInterval !== "undefined")
    beat = setInterval(workBeat, WORK_BEAT_MS);
  return () => {
    const started = work.get(token);
    if (started === undefined) return;
    work.delete(token);
    const end = Date.now();
    if (end - started < WORK_LIMIT_MS) recordActivity(end, true);
    if (!work.size) stopWorkBeat();
  };
}

/** Runs `task` as work the person is waiting on (`startWork`), until it settles. */
export async function whileWorking<T>(task: () => Promise<T>): Promise<T> {
  const done = startWork();
  try {
    return await task();
  } finally {
    done();
  }
}

function workBeat() {
  const now = Date.now();
  if (workRunning(now)) recordActivity(now, true);
  else stopWorkBeat();
}
function stopWorkBeat() {
  clearInterval(beat);
  beat = undefined;
}

let watchingActivity = false;
/**
 * What the person does. Not `focusin`: a dialog the app opens on its own takes focus, and that must
 * not hold off the lock. Window `focus` fires only when the tab itself is brought back.
 */
const ACTIVITY_EVENTS = [
  "pointerdown",
  "pointermove",
  "keydown",
  "wheel",
  "touchstart",
  "touchmove",
  "input",
  "focus",
] as const;
/** Listens for the person in this page, once: input anywhere, scrolling inside any panel, the tab regaining focus. */
export function watchActivity() {
  if (watchingActivity || typeof window === "undefined") return;
  if (typeof window.addEventListener !== "function") return;
  watchingActivity = true;
  const active = () => recordActivity();
  for (const event of ACTIVITY_EVENTS)
    window.addEventListener(event, active, { passive: true });
  // Scroll events don't bubble: capture them from every panel.
  if (typeof document !== "undefined")
    document.addEventListener("scroll", active, {
      passive: true,
      capture: true,
    });
  // The latest activity reaches the shared clock before a reload.
  window.addEventListener("pagehide", () => {
    if (seen > written) writeLocal(ACTIVITY, String(seen));
  });
  // Lock or a new last-activity time in another tab: re-check what this tab holds.
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === LOCKED_AT || event.key === ACTIVITY)
      if (prune()) notifyDropped();
  });
}

// ---------------------------------------------------------------------------------------------
// What this page holds.

interface Unlocked {
  id: string;
  key: CryptoKey;
  /** When the unlock happened: a Lock after it voids it. */
  since: number;
}
/** At most one unlocked account per page. */
let unlocked: Unlocked | null = null;
let unlockGeneration = 0;
/**
 * A newer release was seen (a stale tab is reloading into it): this tab hands its unlock to no
 * other page or worker any more, though it keeps using it itself.
 */
let handoverClosed = false;

/**
 * Password-backed accounts share a device password. Each of their vault keys is wrapped
 * under the key it derives (one Argon2id salt for all). While an account is unlocked that key is
 * held here too, so another account opens without asking again. It goes with the vault key, and is
 * never stored or handed to another page: a reload, locking, the auto-lock delay and leaving the
 * page drop it.
 */
export interface DeviceKey {
  kdf: AccountKdf;
  key: CryptoKey;
}
let device: DeviceKey | null = null;
export function holdDeviceKey(next: DeviceKey) {
  device = next;
}
/** The device password's key, while an account is unlocked here and the auto-lock hasn't run. */
export function heldDeviceKey(): DeviceKey | null {
  prune();
  return unlocked && device ? device : null;
}

/** Drops what this page holds, at once. The other tabs and the worker keep theirs. */
export function wipeUnlock() {
  unlockGeneration++;
  unlocked = null;
  device = null;
  scopeAccountKeyCache();
}

const lockedAt = () => readNumber(LOCKED_AT);

/**
 * Drops what no longer counts: everything, in every tab and the worker, once the delay has passed
 * with no sign of the person; an unlock from before the last Lock. True if this page held an
 * unlock and no longer does.
 */
function prune(now = Date.now()): boolean {
  const held = unlocked !== null;
  if (idleExpired(now)) {
    if (held || readNumber(SHARED)) void expire();
    return held;
  }
  if (unlocked && unlocked.since <= lockedAt()) wipeUnlock();
  return held && !unlocked;
}

/** The delay has passed: this page and the worker drop the unlock (other tabs check the clock). */
async function expire() {
  wipeUnlock();
  writeLocal(SHARED, null);
  writeTabAccount(null);
  await tellWorker({ type: "expire" });
}

const dropped = new Set<() => void>();
/**
 * Calls `listener` when this page's unlock ends without this page asking: Lock in another tab, or
 * the delay seen through another tab's clock. Returns the unsubscribe.
 */
export function onUnlockDropped(listener: () => void) {
  dropped.add(listener);
  return () => void dropped.delete(listener);
}
function notifyDropped() {
  for (const listener of dropped) listener();
}

/** Call right after an unlock, with the raw vault key the unlock produced (the caller zeroes it). */
export async function rememberUnlock(id: string, vaultKey: Uint8Array) {
  watchPageExit();
  watchTabs();
  const attempt = ++unlockGeneration;
  const key = await importVaultKey(vaultKey);
  if (attempt !== unlockGeneration)
    throw new Error(
      "Account opening was interrupted. Open your account again.",
    );
  const since = Date.now();
  watchActivity();
  // Unlocking is a sign of the person; it starts a fresh delay.
  recordActivity(since, true);
  const previous = unlocked?.id;
  unlocked = { id, key, since };
  writeTabAccount(id);
  writeLocal(SHARED, String(since));
  // One account per tab: the one it replaces stays in the worker only while another tab holds it.
  if (previous && previous !== id)
    void tellWorker({ type: "forget", id: previous });
  // In the background: the unlock never waits on the worker.
  void holdInWorker();
}

/** The account this page holds unlocked, if any. */
export function unlockedAccountId(): string | null {
  prune();
  return unlocked?.id ?? null;
}

/**
 * The vault key of `id`, held in this page. Null once the delay has passed, after a Lock, or if
 * this page holds another account or none (`askForUnlock` brings one from the tabs or worker).
 */
export async function resumeUnlock(id: string): Promise<CryptoKey | null> {
  prune();
  return unlocked?.id === id ? unlocked.key : null;
}

/**
 * Forgets the unlock of `id` (or any) in this page and the worker. Other tabs keep theirs and give
 * it to the worker again; `lockEverywhere` is the Lock button.
 */
export async function forgetUnlock(id?: string) {
  if (!id || unlocked?.id === id) wipeUnlock();
  const mine = readTabAccount();
  if (mine && (!id || mine === id)) writeTabAccount(null);
  await tellWorker({ type: "forget", id });
}

/**
 * A newer release is about to load in this tab (stale-release.ts). The page that loads runs code
 * this build never saw, and can claim this build when it asks. So first this tab drops its unlock,
 * every tab stops handing its own over (each keeps using it until it reloads, locks or times out),
 * and the worker drops what it holds and takes nothing more. The reloaded page asks for the
 * password.
 */
export async function closeHandoverForRelease() {
  handoverClosed = true;
  stopHolding();
  wipeUnlock();
  writeTabAccount(null);
  writeLocal(SHARED, null);
  post({ type: "release" });
  await tellWorker({ type: "release" });
}

/** Lock: every account, in every tab and the worker, at once. */
export async function lockEverywhere() {
  const at = Date.now();
  writeLocal(LOCKED_AT, String(at));
  writeLocal(SHARED, null);
  writeTabAccount(null);
  wipeUnlock();
  post({ type: "lock" });
  await tellWorker({ type: "lock", lockedAt: at });
}

/**
 * Clearing this browser's account data: Lock everywhere, the unlock worker is unregistered, and
 * the stores of the old on-disk unlock go too.
 */
export async function clearUnlockSession() {
  await lockEverywhere();
  try {
    const registration = await serviceWorkers()?.getRegistration(WORKER_SCOPE);
    if (registration?.active?.scriptURL.includes(WORKER))
      await registration.unregister();
  } catch {
    /* Nothing registered. */
  }
  await purgeLegacy();
}

let watched: EventTarget | undefined;
/**
 * Leaving the page drops what it holds, whatever the app's own handlers do. It is given to the
 * worker first, so the reload that may follow finds it there.
 */
function watchPageExit() {
  const page = typeof window === "undefined" ? undefined : window;
  if (!page?.addEventListener || watched === page) return;
  page.addEventListener("pagehide", () => {
    if (!handoverClosed && !prune() && unlocked && worker)
      send(worker, hold(unlocked));
    stopHolding();
    wipeUnlock();
  });
  watched = page;
}

// ---------------------------------------------------------------------------------------------
// This tab's account, by address only.

function readTabAccount(): string | null {
  try {
    const id = sessionStorage.getItem(TAB_ACCOUNT);
    return id && /^0x[\da-f]{40}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}
function writeTabAccount(id: string | null) {
  try {
    if (id) sessionStorage.setItem(TAB_ACCOUNT, id);
    else sessionStorage.removeItem(TAB_ACCOUNT);
  } catch {
    /* No session storage: a reload takes the most recent unlock. */
  }
}

// ---------------------------------------------------------------------------------------------
// What a tab or the worker hands over: the key itself, never stored.

interface Handover {
  id: string;
  key: CryptoKey;
  since: number;
}
const usable = (key: unknown): key is CryptoKey =>
  typeof CryptoKey !== "undefined" &&
  key instanceof CryptoKey &&
  !key.extractable &&
  key.algorithm.name === "AES-GCM" &&
  key.usages.includes("decrypt");
const validHandover = (value: unknown): value is Handover => {
  const entry = value as Handover;
  return (
    !!entry &&
    typeof entry.id === "string" &&
    /^0x[\da-f]{40}$/i.test(entry.id) &&
    usable(entry.key) &&
    Number.isSafeInteger(entry.since)
  );
};

/**
 * A page without an unlock of its own (a new tab, a reload, the back/forward cache) asks the
 * site's other tabs and the unlock worker of this build for theirs, preferring the account this
 * tab had open. Resolves true once one arrived; false after a short wait, once the delay has
 * passed or Lock ran, or if nothing of this build holds one.
 */
export async function askForUnlock(): Promise<boolean> {
  watchActivity();
  const tabs = watchTabs();
  prune();
  if (unlocked) return true;
  // The app has one window. A new web view must start locked, including
  // when WebKit restarts while a previous page or worker is still alive.
  if (appShell) return false;
  if (handoverClosed || !readNumber(SHARED) || idleExpired()) return false;
  const want = readTabAccount()?.toLowerCase();
  const wanted = (offer: Handover) => !want || offer.id.toLowerCase() === want;
  const offers: Handover[] = [];
  const request = crypto.randomUUID();
  const generation = unlockGeneration;
  await new Promise<void>((resolve) => {
    const receive = ({ data }: MessageEvent<Message>) => {
      if (
        data?.type === "entry" &&
        data.request === request &&
        data.build === BUILD
      )
        offer(data);
    };
    // One deadline for the tabs and the worker together.
    const timer = setTimeout(finish, SHARE_WAIT_MS);
    function offer(entry: unknown) {
      if (!validHandover(entry)) return;
      offers.push({ id: entry.id, key: entry.key, since: entry.since });
      if (wanted(entry)) finish();
    }
    function finish() {
      clearTimeout(timer);
      tabs?.removeEventListener("message", receive);
      resolve();
    }
    if (tabs) {
      tabs.addEventListener("message", receive);
      post({ type: "ask", request, build: BUILD });
    }
    void askWorker(want).then((reply) => {
      if (reply?.type === "entry") offer(reply);
      // Tabs may still answer until the deadline; with no channel, nothing else will.
      if (!tabs) finish();
    });
  });
  const entry =
    offers.find(wanted) ?? offers.sort((a, b) => b.since - a.since)[0];
  prune();
  if (unlocked) return true;
  // The page left meanwhile, or the entry is from before a Lock or the delay.
  if (
    !entry ||
    generation !== unlockGeneration ||
    entry.since <= lockedAt() ||
    idleExpired()
  )
    return false;
  watchPageExit();
  unlocked = entry;
  writeTabAccount(entry.id);
  void holdInWorker();
  return true;
}

// ---------------------------------------------------------------------------------------------
// Other tabs: a new one asks for the unlock, and Lock reaches all of them.

type Message =
  | { type: "lock" }
  | { type: "release" }
  | { type: "ask"; request: string; build: string }
  | ({ type: "entry"; request: string; build: string } & Handover);
let channel: BroadcastChannel | null | undefined;
function watchTabs(): BroadcastChannel | null {
  if (appShell) return null;
  if (channel !== undefined) return channel;
  if (typeof BroadcastChannel === "undefined") return (channel = null);
  channel = new BroadcastChannel(CHANNEL);
  channel.addEventListener("message", ({ data }: MessageEvent<Message>) => {
    if (data?.type === "lock") {
      const held = unlocked !== null;
      wipeUnlock();
      if (held) notifyDropped();
    } else if (data?.type === "release") {
      // Another tab is loading a newer release: nothing is handed over from here on.
      handoverClosed = true;
      stopHolding();
    } else if (data?.type === "ask" && data.build === BUILD) {
      // Only a page of this build is given the key, and none once a newer release was seen.
      prune();
      if (unlocked && !handoverClosed)
        post({
          type: "entry",
          request: data.request,
          build: BUILD,
          ...unlocked,
        });
    }
  });
  return channel;
}
function post(message: Message) {
  try {
    watchTabs()?.postMessage(message);
  } catch {
    /* A closed channel, or a browser that can't pass a CryptoKey: the tab asks for the password. */
  }
}

// ---------------------------------------------------------------------------------------------
// The unlock worker (public/unlock-worker.js): this build's service worker, memory only.

type WorkerMessage =
  | { type: "hold"; id: string; key: CryptoKey; since: number }
  | { type: "ask"; id?: string }
  | { type: "forget"; id?: string }
  | { type: "lock"; lockedAt: number }
  | { type: "release" }
  | { type: "expire" };
type WorkerReply =
  | ({ type: "entry" } & Handover)
  | { type: "none" | "done" | "refused" };

let container: ServiceWorkerContainer | null | undefined;
const userAgent = () =>
  (typeof navigator !== "undefined" && navigator.userAgent) || "unknown";
function serviceWorkers(): ServiceWorkerContainer | null {
  if (appShell) return null;
  if (container !== undefined) return container;
  try {
    container =
      (typeof navigator !== "undefined" && navigator.serviceWorker) || null;
    if (container && readLocal(WORKER_UNUSABLE) === userAgent())
      container = null;
    // The worker says it could not read a message (a CryptoKey it can't take).
    container?.addEventListener("message", ({ data }) => {
      if (data?.type === "unusable") workerUnusable();
    });
    container?.startMessages?.();
  } catch {
    container = null;
  }
  return container;
}
/** This browser's worker can't take the key: skip it now and on later loads, memory only. */
function workerUnusable() {
  writeLocal(WORKER_UNUSABLE, userAgent());
  container = null;
  worker = null;
  stopHolding();
}
/** `promise`, or `fallback` once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}
const workerUrl = () => `${WORKER}?build=${encodeURIComponent(BUILD)}`;

/** This build's worker, once this page registered it and it is running. */
let worker: ServiceWorker | null = null;
let registering: Promise<ServiceWorker | null> | undefined;
/** This build's worker was replaced (a newer build registered its own): never register it again. */
let superseded = false;
/** Registers this build's worker (a newer one replaces any other build's), once it is active. */
function ownWorker(): Promise<ServiceWorker | null> {
  if (worker?.state === "activated") return Promise.resolve(worker);
  const workers = serviceWorkers();
  if (!workers || superseded) return Promise.resolve(null);
  return (registering ??= (async () => {
    try {
      const registration = await workers.register(workerUrl(), {
        scope: WORKER_SCOPE,
        updateViaCache: "none",
      });
      const mine = [
        registration.active,
        registration.waiting,
        registration.installing,
      ].find((candidate) => candidate?.scriptURL.endsWith(workerUrl()));
      if (!mine || !(await activated(mine))) return null;
      if (!serviceWorkers()) return null;
      mine.addEventListener("statechange", () => {
        if (mine.state !== "redundant") return;
        superseded = true;
        if (worker === mine) worker = null;
      });
      return (worker = mine);
    } catch {
      return null;
    } finally {
      registering = undefined;
    }
  })());
}
function activated(candidate: ServiceWorker): Promise<boolean> {
  if (candidate.state === "activated") return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(false), WORKER_SETUP_MS);
    const change = () => {
      if (candidate.state === "activated") finish(true);
      else if (candidate.state === "redundant") finish(false);
    };
    function finish(result: boolean) {
      clearTimeout(timer);
      candidate.removeEventListener("statechange", change);
      resolve(result);
    }
    candidate.addEventListener("statechange", change);
  });
}
/** The running worker of whichever build, to ask or tell: one of another build refuses and drops. */
async function activeWorker(): Promise<ServiceWorker | null> {
  if (worker?.state === "activated") return worker;
  try {
    return (
      (await serviceWorkers()?.getRegistration(WORKER_SCOPE))?.active ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Sends with the page's build and activity; with `wait` (milliseconds), resolves with the worker's
 * reply, or undefined once that time has passed.
 */
function send(
  target: ServiceWorker,
  message: WorkerMessage,
  wait: number,
): Promise<WorkerReply | undefined>;
function send(target: ServiceWorker, message: WorkerMessage): void;
function send(target: ServiceWorker, message: WorkerMessage, wait = 0) {
  const full = {
    ...message,
    build: BUILD,
    lastActivity: lastActivity(),
    now: Date.now(),
    autoLockMs: autoLockMinutes() * 60_000,
  };
  if (!wait) {
    try {
      target.postMessage(full);
    } catch {
      /* A browser that can't pass a CryptoKey to the worker: memory only. */
    }
    return;
  }
  return new Promise<WorkerReply | undefined>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => finish(undefined), wait);
    function finish(reply: WorkerReply | undefined) {
      clearTimeout(timer);
      port1.onmessage = port1.onmessageerror = null;
      port1.close();
      resolve(reply);
    }
    port1.onmessage = ({ data }: MessageEvent<WorkerReply>) => finish(data);
    // A reply this page can't read: the worker is no use in this browser.
    port1.onmessageerror = () => {
      workerUnusable();
      finish(undefined);
    };
    try {
      target.postMessage(full, [port2]);
    } catch {
      finish(undefined);
    }
  });
}
const hold = ({ id, key, since }: Unlocked): WorkerMessage => ({
  type: "hold",
  id,
  key,
  since,
});

/** The worker's answer, or undefined after SHARE_WAIT_MS (askForUnlock asks the tabs meanwhile). */
function askWorker(id?: string) {
  return within(
    activeWorker().then((target) =>
      target ? send(target, { type: "ask", id }, SHARE_WAIT_MS) : undefined,
    ),
    SHARE_WAIT_MS,
    undefined,
  );
}
/** Tells the worker; waits for it at most SHARE_WAIT_MS (the message still goes after that). */
function tellWorker(message: WorkerMessage) {
  return within(
    activeWorker().then((target) =>
      target ? send(target, message, SHARE_WAIT_MS) : undefined,
    ),
    SHARE_WAIT_MS,
    undefined,
  );
}

let holding: ReturnType<typeof setInterval> | undefined;
/**
 * Gives the worker what this page holds, and keeps doing so while it holds it: a worker the browser
 * ended, or one that dropped it for another build's page, gets it back, and the messages keep the
 * worker running. Nothing is given once the delay has passed or after a Lock.
 */
async function holdInWorker() {
  if (handoverClosed || prune() || !unlocked) return stopHolding();
  const held = unlocked;
  const target = await within(ownWorker(), WORKER_SETUP_MS, null);
  if (!target || unlocked !== held || handoverClosed) return;
  await send(target, hold(held), WORKER_SETUP_MS);
  if (holding !== undefined || typeof setInterval === "undefined") return;
  holding = setInterval(() => void holdInWorker(), HOLD_EVERY_MS);
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", holdWhenVisible);
}
function holdWhenVisible() {
  if (document.visibilityState === "visible") void holdInWorker();
}
function stopHolding() {
  clearInterval(holding);
  holding = undefined;
  if (typeof document !== "undefined")
    document.removeEventListener("visibilitychange", holdWhenVisible);
}

// ---------------------------------------------------------------------------------------------
// Load.

/** The old on-disk unlock (a session key in IndexedDB, a ciphertext in sessionStorage) goes. */
function purgeLegacy(): Promise<void> {
  try {
    sessionStorage.removeItem(LEGACY_ENTRY);
  } catch {
    /* No session storage. */
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(LEGACY_DATABASE);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * On every load, before anything is handed over: the old on-disk unlock is deleted, and if the
 * delay passed while no SEAL page was open (or every one slept), the worker drops what it holds.
 */
export function startUnlockSession() {
  void purgeLegacy();
  if (idleExpired() && readNumber(SHARED)) void expire();
  watchActivity();
  watchTabs();
}

if (
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function"
)
  startUnlockSession();
