import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodeBase64 } from "./account-file";

/**
 * The unlock lasts until the person stops using SEAL, and lives only in memory: this page, the
 * site's other tabs and the unlock worker (public/unlock-worker.js, run here from its real script).
 * One last-activity clock for every tab, a reload keeps the unlock while the worker runs, the
 * auto-lock delay ends it for good, Lock ends it everywhere, and nothing passes to another build.
 * Each `load()` is a page load: fresh module memory over the same browser storage and workers.
 */
const ID = `0x${"ab".repeat(20)}`;
const OTHER = `0x${"cd".repeat(20)}`;
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 10, 27, 9);
const WORKER_SOURCE = readFileSync(
  new URL("../public/unlock-worker.js", import.meta.url),
  "utf8",
);

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
}

/**
 * The browser's service workers for this site. The worker runs the real script in this process,
 * with the page's messages structured-cloned to it. `restart()` is the browser ending the worker
 * (no tab kept it running, or the browser quit) and starting it again on the next message: the
 * registration stays on disk, the memory does not. Registering another script replaces it.
 * `neverActivates` is a worker stuck installing; `cannotTakeKeys` is a browser whose service
 * workers can't deserialize a CryptoKey (WebKit bugs 183167, 284444): the worker gets
 * `messageerror` instead.
 */
function serviceWorkers() {
  const options = { neverActivates: false, cannotTakeKeys: false };
  const container = Object.assign(new EventTarget(), {
    startMessages() {},
    async register(url: string) {
      const script = new URL(url, "https://app.example/").href;
      if (options.neverActivates)
        return {
          active: null,
          waiting: null,
          installing: Object.assign(new EventTarget(), {
            scriptURL: script,
            state: "installing",
            postMessage() {},
          }),
        };
      if (handle?.scriptURL !== script) {
        // Another script: the old worker, and the new one itself, learn that it is installing;
        // then it replaces the old one.
        const previous = running;
        const old = handle;
        install(script);
        for (const scope of [previous?.scope, running!.scope]) {
          if (!scope) continue;
          scope.installing = { scriptURL: script };
          scope.dispatchEvent(new Event("updatefound"));
          scope.installing = null;
        }
        if (old) {
          old.state = "redundant";
          old.dispatchEvent(new Event("statechange"));
        }
      }
      return registration();
    },
    // A worker stuck installing: the registration lookup never settles either.
    getRegistration: () =>
      options.neverActivates
        ? new Promise<undefined>(() => {})
        : Promise.resolve(registration()),
  });
  /** What the worker posts to a page arrives on the page's `navigator.serviceWorker`. */
  const source = {
    type: "window",
    postMessage(data: unknown) {
      const event = Object.assign(new Event("message"), {
        data: structuredClone(data),
      });
      queueMicrotask(() => container.dispatchEvent(event));
    },
  };
  let running:
    | {
        self: EventTarget;
        scope: EventTarget & { installing: { scriptURL: string } | null };
      }
    | undefined;
  let handle:
    | (EventTarget & {
        scriptURL: string;
        state: string;
        postMessage(data: unknown, ports?: MessagePort[]): void;
      })
    | undefined;
  const messages: unknown[] = [];
  function run(script: string) {
    const scope = Object.assign(new EventTarget(), {
      installing: null as { scriptURL: string } | null,
    });
    const self = Object.assign(new EventTarget(), {
      location: new URL(script),
      registration: scope,
      skipWaiting: () => Promise.resolve(),
    });
    new Function("self", WORKER_SOURCE)(self);
    running = { self, scope };
  }
  function install(script: string) {
    run(script);
    const worker = Object.assign(new EventTarget(), {
      scriptURL: script,
      state: "activated",
      postMessage(data: unknown, ports: MessagePort[] = []) {
        if (worker !== handle || !running) return;
        const copy = structuredClone(data);
        messages.push(copy);
        const unreadable =
          options.cannotTakeKeys &&
          (copy as { key?: unknown }).key instanceof CryptoKey;
        const event = unreadable
          ? Object.assign(new Event("messageerror"), {
              data: null,
              ports: [],
              source,
            })
          : Object.assign(new Event("message"), {
              data: copy,
              ports,
              source,
            });
        const target = running.self;
        queueMicrotask(() => target.dispatchEvent(event));
      },
    });
    handle = worker;
  }
  const registration = () =>
    handle && {
      active: handle,
      waiting: null,
      installing: null,
      unregister: async () => {
        running = handle = undefined;
        return true;
      },
    };
  return {
    container,
    options,
    messages,
    restart() {
      if (handle) run(handle.scriptURL);
    },
    /** A newer worker starts installing; the running one is still active until it takes over. */
    newVersionFound() {
      if (!running) return;
      running.scope.installing = {
        scriptURL: "https://app.example/unlock-worker.js?build=newer",
      };
      running.scope.dispatchEvent(new Event("updatefound"));
      running.scope.installing = null;
    },
    get script() {
      return handle?.scriptURL;
    },
  };
}

/**
 * The browser's BroadcastChannels, fresh for each test: each listener gets its own structured
 * clone, as in a browser (Node's own channel can't clone a CryptoKey to more than one listener).
 */
function broadcastChannels() {
  const open = new Map<string, Set<EventTarget>>();
  return class extends EventTarget {
    constructor(readonly name: string) {
      super();
      if (!open.has(name)) open.set(name, new Set());
      open.get(name)!.add(this);
    }
    postMessage(data: unknown) {
      for (const other of open.get(this.name) ?? [])
        if (other !== this) {
          const event = Object.assign(new Event("message"), {
            data: structuredClone(data),
          });
          queueMicrotask(() => other.dispatchEvent(event));
        }
    }
    close() {
      open.get(this.name)?.delete(this);
    }
  };
}

let local: ReturnType<typeof storage>;
let tab: ReturnType<typeof storage>;
let workers: ReturnType<typeof serviceWorkers>;
let page: EventTarget;
/** Pages of other tabs: they leave when the test ends. */
let tabs: EventTarget[] = [];
let now = T0;
const raw = () => Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const realSetTimeout = globalThis.setTimeout;
/** Whether `promise` settles with no timer advancing (fake timers stay put meanwhile). */
async function settlesAtOnce(promise: Promise<unknown>) {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await new Promise((resolve) => realSetTimeout(resolve, 50));
  return settled;
}
const fakeTimers = () =>
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });

/**
 * A page load at time `at`, of build `build`: the previous page leaves, the module starts over,
 * storage and the worker stay. `serviceWorker: false` is a browser without service workers.
 */
async function load(
  at = now,
  { build = "build-a", serviceWorker = true } = {},
) {
  now = at;
  page?.dispatchEvent(new Event("pagehide"));
  page = new EventTarget();
  vi.stubGlobal("window", page);
  stubBuild(build);
  vi.stubGlobal(
    "navigator",
    serviceWorker
      ? { serviceWorker: workers.container, userAgent: "Test Browser" }
      : {},
  );
  vi.resetModules();
  return import("./account-session");
}
/** Another tab of the same browser: its own page and module, the same storage, channel and worker. */
async function otherTab(build = "build-a") {
  const other = new EventTarget();
  tabs.push(other);
  vi.stubGlobal("window", other);
  stubBuild(build);
  vi.resetModules();
  return import("./account-session");
}
function stubBuild(build: string) {
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
    querySelector: (selector: string) =>
      selector === 'meta[name="seal-build"]'
        ? { getAttribute: () => build }
        : null,
  });
}
/** The browser quits (or crashes): pages and workers end; disk, and a restored sessionStorage, stay. */
async function quitBrowser() {
  page.dispatchEvent(new Event("pagehide"));
  workers.restart();
}
/** Keys open what the original key sealed: the same vault key. */
async function sameKey(key: CryptoKey) {
  const original = await crypto.subtle.importKey(
    "raw",
    raw(),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = new Uint8Array(12);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    original,
    new Uint8Array([7]),
  );
  return (
    new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, sealed),
    )[0] === 7
  );
}
/** Every IndexedDB database's every value, as found on disk. */
async function everythingInIndexedDb() {
  const found: unknown[] = [];
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name!);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (const store of db.objectStoreNames)
      found.push(
        ...(await new Promise<unknown[]>((resolve, reject) => {
          const request = db.transaction(store).objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        })),
      );
    db.close();
  }
  return { names: (await indexedDB.databases()).map((db) => db.name), found };
}

type Session = Awaited<ReturnType<typeof load>>;
/**
 * Unlocks `id` in `session`, then waits for the worker to take it: the unlock itself never waits
 * for the worker, which gets it in the background.
 */
async function unlock(session: Session, id = ID) {
  const before = workers.messages.length;
  await session.rememberUnlock(id, raw());
  await vi.waitFor(() =>
    expect(workers.messages.slice(before)).toContainEqual(
      expect.objectContaining({ type: "hold", id }),
    ),
  );
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
  local = storage();
  tab = storage();
  workers = serviceWorkers();
  vi.stubGlobal("BroadcastChannel", broadcastChannels());
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", tab);
  now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
  for (const target of [page, ...tabs.splice(0)])
    target?.dispatchEvent(new Event("pagehide"));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("nothing that unlocks is written to disk: after the browser quits, the password is needed", async () => {
  let session = await load();
  const bytes = raw();
  await session.rememberUnlock(ID, bytes);
  expect(session.unlockedAccountId()).toBe(ID);
  // Disk: no key, wrapped key or ciphertext anywhere, only times and this tab's account address.
  const disk = await everythingInIndexedDb();
  expect(disk.names).not.toContain("seal-account-unlock-v2");
  expect(disk.found.some((value) => value instanceof CryptoKey)).toBe(false);
  const web = JSON.stringify([...tab.values, ...local.values]);
  expect(web).not.toContain(encodeBase64(raw()));
  expect(web).not.toMatch(/ciphertext|"iv"/);
  expect([...tab.values.keys()]).toEqual(["seal:unlock-account:v1"]);
  expect(tab.getItem("seal:unlock-account:v1")).toBe(ID);

  // The browser quits with the account open, and restores the session (sessionStorage) after.
  await quitBrowser();
  session = await load(T0 + MINUTE);
  expect(await session.askForUnlock()).toBe(false);
  expect(session.unlockedAccountId()).toBeNull();
  expect(await session.resumeUnlock(ID)).toBeNull();
});

it("a load deletes the old on-disk unlock: the IndexedDB session key and the sessionStorage ciphertext", async () => {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("seal-account-unlock-v2", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
  tab.setItem("seal:unlock:v2", JSON.stringify({ v: 2, id: ID }));
  await load();
  expect(tab.getItem("seal:unlock:v2")).toBeNull();
  await vi.waitFor(async () =>
    expect((await indexedDB.databases()).map((db) => db.name)).not.toContain(
      "seal-account-unlock-v2",
    ),
  );
});

it("a reload inside the delay keeps the account unlocked: the worker hands the key back from memory", async () => {
  let session = await load();
  expect(session.DEFAULT_AUTO_LOCK_MINUTES).toBe(20);
  expect(session.autoLockMinutes()).toBe(20);
  await unlock(session, ID);
  expect(workers.script).toBe(
    "https://app.example/unlock-worker.js?build=build-a",
  );

  session = await load(T0 + 19 * MINUTE);
  // Nothing before it asks: the page holds nothing of its own.
  expect(session.unlockedAccountId()).toBeNull();
  expect(await session.askForUnlock()).toBe(true);
  expect(session.unlockedAccountId()).toBe(ID);
  const key = await session.resumeUnlock(ID);
  expect(key).toBeInstanceOf(CryptoKey);
  expect(key!.extractable).toBe(false);
  expect(await sameKey(key!)).toBe(true);
  expect(await session.resumeUnlock(OTHER)).toBeNull();
});

it("the worker gets the unlock back on leaving the page, so a reload works even after the browser ended an idle worker", async () => {
  let session = await load();
  await unlock(session, ID);
  // The browser ended the worker (a background tab's messages were throttled): it is empty.
  workers.restart();
  // The reload: leaving the page gives it to the worker again.
  session = await load(T0 + MINUTE);
  expect(await session.askForUnlock()).toBe(true);
  expect(session.unlockedAccountId()).toBe(ID);
});

it("a page of another build gets nothing, from the worker or the tabs, and the worker drops the key", async () => {
  let session = await load();
  await unlock(session, ID);
  // An open tab of the old build, still holding the unlock.
  const old = await otherTab("build-a");
  expect(await old.askForUnlock()).toBe(true);

  // A new release: a page of build-b asks both, and is refused. No tab even sends the key.
  const listener = new BroadcastChannel("seal:unlock");
  const sent: string[] = [];
  listener.addEventListener("message", (event) =>
    sent.push((event as MessageEvent).data.type),
  );
  session = await load(T0 + MINUTE, { build: "build-b" });
  expect(await session.askForUnlock()).toBe(false);
  expect(sent).toEqual(["ask"]);
  expect(session.unlockedAccountId()).toBeNull();
  expect(workers.messages.at(-1)).toMatchObject({
    type: "ask",
    build: "build-b",
  });
  // An answer that says it is from build-a is not taken either.
  const key = (await old.resumeUnlock(ID))!;
  listener.addEventListener("message", (event) => {
    const data = (event as MessageEvent).data;
    if (data.type === "ask")
      listener.postMessage({
        ...data,
        type: "entry",
        build: "build-a",
        id: ID,
        key,
        since: T0,
      });
  });
  expect(await session.askForUnlock()).toBe(false);
  listener.close();
  // The old worker dropped it on hearing from build-b: a page of build-a finds nothing there.
  old.wipeUnlock();
  const again = await otherTab("build-a");
  expect(await again.askForUnlock()).toBe(false);

  // Unlocked with the password, build-b registers its own worker, which starts empty.
  await unlock(session, ID);
  expect(workers.script).toBe(
    "https://app.example/unlock-worker.js?build=build-b",
  );
  session = await load(T0 + 2 * MINUTE, { build: "build-b" });
  expect(await session.askForUnlock()).toBe(true);
});

it("a new build's worker starts empty: installing it drops what the old one held", async () => {
  let session = await load();
  await unlock(session, ID);
  // The new build's worker is found while the old one still runs: the old one drops the key.
  workers.newVersionFound();
  session = await load(T0 + MINUTE / 2);
  expect(await session.askForUnlock()).toBe(false);
  await unlock(session, ID);
  // A page of the new build registers its worker without asking anything.
  session = await load(T0 + MINUTE, { build: "build-b" });
  await workers.container.register("/unlock-worker.js?build=build-b");
  expect(await session.askForUnlock()).toBe(false);
  // Nor does a page claiming the old build: the old worker is gone, the new one refuses.
  session = await load(T0 + 2 * MINUTE, { build: "build-a" });
  expect(await session.askForUnlock()).toBe(false);
});

it("after the delay with no activity it locks, the worker drops the key, and a reload asks for the password", async () => {
  let session = await load();
  await unlock(session, ID);
  // In the page: the timer's check finds the delay passed.
  now = T0 + 20 * MINUTE;
  expect(session.unlockedAccountId()).toBeNull();
  expect(await session.resumeUnlock(ID)).toBeNull();
  await vi.waitFor(() =>
    expect(workers.messages.at(-1)).toMatchObject({ type: "expire" }),
  );
  // A reload long after: nothing is left to hand over, from the worker either.
  session = await load(T0);
  await unlock(session, ID);
  session = await load(T0 + 3 * 60 * MINUTE);
  expect(await session.askForUnlock()).toBe(false);
  expect(session.unlockedAccountId()).toBeNull();
  // A page that skips the clock check still finds the worker empty.
  local.setItem("seal:last-activity:v1", String(T0 + 3 * 60 * MINUTE));
  local.setItem("seal:unlock-shared:v1", String(T0));
  const fresh = await load(T0 + 3 * 60 * MINUTE + 1);
  expect(await fresh.askForUnlock()).toBe(false);
});

it("the worker keeps its own clock: once the delay passes with no activity reported, it drops the key", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let session = await load();
    await unlock(session, ID);
    // The page goes away; nothing reports activity to the worker after T0.
    page.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    now = T0 + 21 * MINUTE;
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    // A page whose clock says the person was just here (another tab's activity) still gets nothing.
    local.setItem("seal:last-activity:v1", String(now));
    session = await load(now);
    const asked = session.askForUnlock();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await asked).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("activity pushes the deadline out, in any tab; activity after the deadline doesn't bring the unlock back", async () => {
  const session = await load();
  await unlock(session, ID);
  session.recordActivity(T0 + 15 * MINUTE);
  now = T0 + 34 * MINUTE;
  expect(session.unlockedAccountId()).toBe(ID);
  // Another tab's activity reaches this one through the shared clock.
  local.setItem("seal:last-activity:v1", String(T0 + 30 * MINUTE));
  now = T0 + 49 * MINUTE;
  expect(await session.resumeUnlock(ID)).toBeInstanceOf(CryptoKey);
  // The person comes back after the delay: the gap is checked before their activity counts.
  session.recordActivity(T0 + 51 * MINUTE);
  expect(session.unlockedAccountId()).toBeNull();
  expect(await session.resumeUnlock(ID)).toBeNull();
});

/** `ms` pass on the clock, the page's timers (and the worker's) running as they come due. */
async function pass(ms: number, step = 5_000) {
  for (let left = ms; left > 0; left -= step) {
    const by = Math.min(step, left);
    now += by;
    await vi.advanceTimersByTimeAsync(by);
  }
}

it("an action the person waits on holds off the auto-lock in every tab and the worker; the delay starts again when it ends", async () => {
  fakeTimers();
  try {
    const session = await load();
    await unlock(session, ID);
    const other = await otherTab();
    // Four payments proved and sent one after another, with no input for 25 minutes.
    await pass(MINUTE);
    const done = session.startWork();
    expect(session.workRunning()).toBe(true);
    await pass(25 * MINUTE);
    expect(session.unlockedAccountId()).toBe(ID);
    // The other tab reads the same clock; the worker was told it too.
    expect(other.idleExpired()).toBe(false);
    const told = workers.messages.filter(
      (message) => (message as { type: string }).type === "hold",
    );
    expect(
      (told.at(-1) as { lastActivity: number }).lastActivity,
    ).toBeGreaterThan(T0 + 25 * MINUTE);
    // It ends: the normal delay runs from then.
    done();
    done();
    expect(session.workRunning()).toBe(false);
    const ended = now;
    await pass(19 * MINUTE);
    expect(session.unlockedAccountId()).toBe(ID);
    now = ended + 20 * MINUTE;
    expect(session.unlockedAccountId()).toBeNull();
    expect(other.idleExpired()).toBe(true);
    await vi.waitFor(() =>
      expect(workers.messages.at(-1)).toMatchObject({ type: "expire" }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("work held off the lock only while it runs: overlapping work ends with the last one, a failure ends it too", async () => {
  fakeTimers();
  try {
    const session = await load();
    await unlock(session, ID);
    const first = session.startWork();
    const failing = session.whileWorking(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30 * MINUTE));
      throw new Error("The relayer refused it.");
    });
    failing.catch(() => {});
    await pass(30 * MINUTE);
    await expect(failing).rejects.toThrow("refused");
    expect(session.workRunning()).toBe(true);
    await pass(10 * MINUTE);
    expect(session.unlockedAccountId()).toBe(ID);
    first();
    expect(session.workRunning()).toBe(false);
    await pass(19 * MINUTE);
    expect(session.unlockedAccountId()).toBe(ID);
    await pass(MINUTE);
    expect(session.unlockedAccountId()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("stuck work stops holding off the lock after its limit; work never reopens an ended unlock, and Lock still ends it at once", async () => {
  fakeTimers();
  try {
    let session = await load();
    await unlock(session, ID);
    // A proof that never settles: it counts for WORK_LIMIT_MS, then the delay runs as usual.
    const stuck = session.startWork();
    await pass(session.WORK_LIMIT_MS - MINUTE, 15_000);
    expect(session.unlockedAccountId()).toBe(ID);
    await pass(MINUTE + 20 * MINUTE, 15_000);
    expect(session.workRunning()).toBe(false);
    expect(session.unlockedAccountId()).toBeNull();
    // Its late end is no sign of the person.
    const before = session.lastActivity();
    stuck();
    expect(session.lastActivity()).toBe(before);

    // The delay already ran out: work started now doesn't bring the unlock back.
    session = await load(now);
    await unlock(session, ID);
    now += 21 * MINUTE;
    const late = session.startWork();
    expect(session.unlockedAccountId()).toBeNull();
    late();

    // Lock while work runs: locked at once, and the work keeps it locked.
    session = await load(now);
    await unlock(session, ID);
    const running = session.startWork();
    await session.lockEverywhere();
    expect(session.unlockedAccountId()).toBeNull();
    await pass(MINUTE);
    expect(session.unlockedAccountId()).toBeNull();
    running();
    expect(session.unlockedAccountId()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("a last activity in the future, or none at all, keeps nothing open", async () => {
  const session = await load();
  await unlock(session, ID);
  local.setItem("seal:last-activity:v1", String(T0 + 24 * 60 * MINUTE));
  expect(session.idleExpired(T0 + MINUTE)).toBe(true);
  expect(session.unlockedAccountId()).toBeNull();
  local.clear();
  const fresh = await load(T0 + MINUTE);
  expect(fresh.idleExpired()).toBe(true);
});

it("a changed delay applies at once; a saved choice is kept", async () => {
  const session = await load();
  await unlock(session, ID);
  now = T0 + 7 * MINUTE;
  expect(session.unlockedAccountId()).toBe(ID);
  session.setAutoLockMinutes(60);
  now = T0 + 45 * MINUTE;
  expect(session.unlockedAccountId()).toBe(ID);
  session.setAutoLockMinutes(30);
  expect(session.unlockedAccountId()).toBeNull();
  expect(() => session.setAutoLockMinutes(7)).toThrow(
    "listed auto-lock delays",
  );
  local.setItem("seal:auto-lock-minutes", "15");
  expect(session.autoLockMinutes()).toBe(15);
  expect(session.AUTO_LOCK_CHOICES).toContain(20);
});

it("Lock clears the worker at once and voids any unlock from before it", async () => {
  const session = await load();
  await unlock(session, ID);
  session.holdDeviceKey({ kdf: {} as never, key: {} as CryptoKey });
  await session.lockEverywhere();
  expect(session.unlockedAccountId()).toBeNull();
  expect(session.heldDeviceKey()).toBeNull();
  expect(tab.getItem("seal:unlock-account:v1")).toBeNull();
  expect(Number(local.getItem("seal:locked-at:v1"))).toBe(T0);
  // The worker holds nothing, even for a page that skips the shared-unlock flag and lock time.
  now = T0 + MINUTE;
  local.setItem("seal:unlock-shared:v1", String(T0));
  local.removeItem("seal:locked-at:v1");
  const other = await load();
  expect(await other.askForUnlock()).toBe(false);
  expect(other.unlockedAccountId()).toBeNull();
  // A new unlock after the Lock works as before.
  local.setItem("seal:locked-at:v1", String(T0));
  await unlock(other, ID);
  const reloaded = await load(T0 + 2 * MINUTE);
  expect(await reloaded.askForUnlock()).toBe(true);
  expect(await reloaded.resumeUnlock(ID)).toBeInstanceOf(CryptoKey);
});

it("Lock in another tab drops this tab's unlock at once and tells the app", async () => {
  const session = await load();
  await unlock(session, ID);
  const dropped = vi.fn();
  session.onUnlockDropped(dropped);
  const other = await otherTab();
  now = T0 + MINUTE;
  await other.lockEverywhere();
  await vi.waitFor(() => expect(dropped).toHaveBeenCalled());
  expect(session.unlockedAccountId()).toBeNull();
  expect(await session.resumeUnlock(ID)).toBeNull();
});

it("a new tab takes the unlock from an open tab; a reloaded one waits for the account it had, else takes the most recent", async () => {
  const session = await load();
  await unlock(session, ID);
  // A new tab of the same build, in a browser without service workers: the open tab answers.
  vi.stubGlobal("navigator", {});
  const fresh = await otherTab();
  expect(await fresh.askForUnlock()).toBe(true);
  expect(fresh.unlockedAccountId()).toBe(ID);
  expect(await sameKey((await fresh.resumeUnlock(ID))!)).toBe(true);
  // This tab had OTHER open, which nothing holds: after the wait it takes ID.
  fresh.wipeUnlock();
  tab.setItem("seal:unlock-account:v1", OTHER);
  const mine = await otherTab();
  expect(await mine.askForUnlock()).toBe(true);
  expect(mine.unlockedAccountId()).toBe(ID);
});

it("without service workers the unlock stays in memory: a reload of the only tab asks for the password", async () => {
  let session = await load(T0, { serviceWorker: false });
  await session.rememberUnlock(ID, raw());
  expect(session.unlockedAccountId()).toBe(ID);
  expect(workers.script).toBeUndefined();
  expect((await everythingInIndexedDb()).found).toEqual([]);
  session = await load(T0 + MINUTE, { serviceWorker: false });
  expect(await session.askForUnlock()).toBe(false);
  expect(session.unlockedAccountId()).toBeNull();
});

it("the device password's key is never handed over: a reload keeps the account but not the key that opens the others", async () => {
  let session = await load();
  await unlock(session, ID);
  const device = { kdf: {} as never, key: {} as CryptoKey };
  session.holdDeviceKey(device);
  expect(session.heldDeviceKey()).toBe(device);
  session = await load(T0 + MINUTE);
  expect(await session.askForUnlock()).toBe(true);
  expect(await session.resumeUnlock(ID)).toBeInstanceOf(CryptoKey);
  expect(session.heldDeviceKey()).toBeNull();
});

it("leaving the page drops the key from memory; forgetting it drops it from the worker too", async () => {
  const session = await load();
  await unlock(session, ID);
  page.dispatchEvent(new Event("pagehide"));
  // Gone from memory, back from the worker (the back/forward cache).
  expect(await session.resumeUnlock(ID)).toBeNull();
  expect(await session.askForUnlock()).toBe(true);
  expect(await session.resumeUnlock(ID)).toBeInstanceOf(CryptoKey);
  await session.forgetUnlock(ID);
  expect(session.unlockedAccountId()).toBeNull();
  expect(tab.getItem("seal:unlock-account:v1")).toBeNull();
  expect(await session.askForUnlock()).toBe(false);
});

it("leaving during an initial unlock does not keep the unfinished key", async () => {
  const session = await load();
  const opening = session.rememberUnlock(ID, raw());
  page.dispatchEvent(new Event("pagehide"));
  await expect(opening).rejects.toThrow("Account opening was interrupted");
  expect(session.unlockedAccountId()).toBeNull();
  expect(workers.messages).toEqual([]);
});

it("clearing the account data locks everywhere and unregisters the worker", async () => {
  const session = await load();
  await unlock(session, ID);
  await session.clearUnlockSession();
  expect(session.unlockedAccountId()).toBeNull();
  expect(workers.script).toBeUndefined();
  expect(await workers.container.getRegistration()).toBeUndefined();
});

it("a worker that never starts delays nothing: the unlock is at once, and a reload asks for 300 ms at most", async () => {
  fakeTimers();
  try {
    workers.options.neverActivates = true;
    let session = await load();
    expect(await settlesAtOnce(session.rememberUnlock(ID, raw()))).toBe(true);
    expect(session.unlockedAccountId()).toBe(ID);
    // A reload of the only tab: the tabs and the worker share one 300 ms deadline.
    session = await load(T0 + MINUTE);
    const asked = session.askForUnlock();
    await vi.advanceTimersByTimeAsync(299);
    expect(await settlesAtOnce(asked)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await asked).toBe(false);
    // Lock waits for it 300 ms at most.
    const locked = session.lockEverywhere();
    await vi.advanceTimersByTimeAsync(300);
    expect(await settlesAtOnce(locked)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("a browser whose worker can't take a CryptoKey delays nothing, and its later loads ask the tabs only", async () => {
  fakeTimers();
  try {
    workers.options.cannotTakeKeys = true;
    let session = await load();
    expect(await settlesAtOnce(session.rememberUnlock(ID, raw()))).toBe(true);
    expect(session.unlockedAccountId()).toBe(ID);
    // The worker got a messageerror for the key, and said so.
    await vi.waitFor(() =>
      expect(local.getItem("seal:unlock-worker-unusable:v1")).toBe(
        "Test Browser",
      ),
    );
    const other = await otherTab();
    expect(await other.askForUnlock()).toBe(true);

    // The next load skips the worker: the open tab hands the unlock over, at once.
    const sent = workers.messages.length;
    session = await load(T0 + MINUTE);
    const asked = session.askForUnlock();
    expect(await settlesAtOnce(asked)).toBe(true);
    expect(await asked).toBe(true);
    expect(workers.messages.length).toBe(sent);
    // With no other tab, a reload asks for the password after the 300 ms wait.
    for (const target of [page, ...tabs.splice(0)])
      target.dispatchEvent(new Event("pagehide"));
    session = await load(T0 + 2 * MINUTE);
    const again = session.askForUnlock();
    await vi.advanceTimersByTimeAsync(300);
    expect(await again).toBe(false);
    expect(workers.messages.length).toBe(sent);
  } finally {
    vi.useRealTimers();
  }
});

it("before a stale tab reloads into a new release, its unlock and the worker's are dropped, and no tab hands one over", async () => {
  let session = await load();
  await unlock(session);
  const open = await otherTab();
  expect(await open.askForUnlock()).toBe(true);

  await session.closeHandoverForRelease();
  expect(session.unlockedAccountId()).toBeNull();
  expect(tab.getItem("seal:unlock-account:v1")).toBeNull();
  expect(workers.messages.at(-1)).toMatchObject({ type: "release" });
  // The other tab keeps its account open for itself.
  await vi.waitFor(() => expect(open.unlockedAccountId()).toBe(ID));

  // The new release's page claims the old build, and finds the unlock marked shared: nothing
  // answers with a key, from the tabs or the worker.
  const listener = new BroadcastChannel("seal:unlock");
  const sent: string[] = [];
  listener.addEventListener("message", (event) =>
    sent.push((event as MessageEvent).data.type),
  );
  session = await load(T0 + MINUTE, { build: "build-a" });
  local.setItem("seal:unlock-shared:v1", String(T0));
  expect(await session.askForUnlock()).toBe(false);
  expect(sent).toEqual(["ask"]);
  listener.close();
  expect(workers.messages.at(-1)).toMatchObject({ type: "ask" });
  // Its own password opens the account.
  await session.rememberUnlock(ID, raw());
  expect(session.unlockedAccountId()).toBe(ID);
});
