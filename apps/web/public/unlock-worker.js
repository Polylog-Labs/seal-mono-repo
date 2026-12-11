/**
 * SEAL's unlock holder: keeps an open account's vault key in this worker's memory so a reload of
 * the only SEAL tab opens without the password. Nothing else.
 *
 * - Memory only. Nothing is written to IndexedDB, the Cache API or any other store, and the browser
 *   ends this worker (and what it holds) about 30 seconds after the last SEAL tab stops talking to
 *   it, and always when it quits or crashes.
 * - No fetch handler and no caching: it never sees or answers a request. Its scope,
 *   /unlock-worker/, holds no page, so it controls none.
 * - One build. It is registered as `/unlock-worker.js?build=<id>` by the page of that build, and
 *   answers only a page that reports the same build. Any other build's message, another build's
 *   worker being installed, or a page's word that a newer release is loading (`release`) drops
 *   everything it holds, so an honest new release asks for the password. The build a page reports
 *   is its own word: code already running in this origin can claim any build, and nothing here
 *   stops it.
 * - Lock drops everything; so does the auto-lock delay with no sign of the person, timed on this
 *   worker's own clock from the shared activity time each page reports.
 *
 * Messages (account-session.ts): every one carries `build`, and the page's activity
 * (`lastActivity`, `now`, `autoLockMs`). `hold` keeps `{id, key, since}`, `ask` answers with the
 * held entry for `id` (or the most recent one), `forget` drops `id`, `lock` and `expire` drop
 * everything, and `release` drops everything and takes nothing more. A reply, if any, goes to the
 * MessagePort sent with the message. A message this worker can't read (a browser whose service
 * workers can't take a CryptoKey) gets `unusable` back, and the page stops using the worker.
 */
"use strict";

const BUILD = new URL(self.location.href).searchParams.get("build") || "";
const ACCOUNT = /^0x[\da-f]{40}$/i;

/** id -> { key, since } */
let held = new Map();
/** The last sign of the person, on this worker's clock. */
let lastActivity = 0;
let autoLockMs = 0;
/** When Lock last ran: an unlock from before it is void. */
let lockedAt = 0;
/** A newer worker is installing, or a newer release is loading: this one holds and hands over nothing more. */
let retiring = false;
let timer;

function drop() {
  held = new Map();
  clearTimeout(timer);
  timer = undefined;
}
function expired(now) {
  return !lastActivity || !autoLockMs || now - lastActivity >= autoLockMs;
}
/** Drops everything once the delay passes with no newer activity reported. */
function schedule() {
  clearTimeout(timer);
  timer = undefined;
  if (!held.size) return;
  timer = setTimeout(
    () => {
      if (expired(Date.now())) drop();
      else schedule();
    },
    Math.max(0, lastActivity + autoLockMs - Date.now()) + 50,
  );
}
/** The page's activity, as an age on its clock, moved onto this worker's clock. */
function observe(data, now) {
  const idle = data.now - data.lastActivity;
  if (
    !Number.isSafeInteger(data.lastActivity) ||
    !Number.isSafeInteger(data.now) ||
    !Number.isSafeInteger(data.autoLockMs) ||
    data.lastActivity <= 0 ||
    data.autoLockMs <= 0
  )
    return;
  // A last activity far ahead of the page's clock is no sign of anyone (as in the page).
  if (idle < -5 * 60_000) return;
  lastActivity = Math.max(lastActivity, now - Math.max(0, idle));
  autoLockMs = data.autoLockMs;
}
function latest() {
  let found;
  for (const [id, entry] of held)
    if (!found || entry.since > found.since) found = { id, ...entry };
  return found;
}

self.addEventListener("install", () => self.skipWaiting());
// Another worker is being installed: a new build was loaded. Nothing passes to it. (This worker's
// own installation fires the same event, with itself installing.)
self.registration.addEventListener("updatefound", () => {
  const installing = self.registration.installing;
  if (installing && installing.scriptURL === self.location.href) return;
  retiring = true;
  drop();
});

// The page sent what this browser can't pass to a service worker (some Safari versions can't take
// a CryptoKey here): tell it, so it keeps the unlock in its own memory only.
self.addEventListener("messageerror", (event) => {
  try {
    event.source?.postMessage({ type: "unusable" });
  } catch {
    /* The page is gone. */
  }
});

self.addEventListener("message", (event) => {
  const data = event.data;
  const port = event.ports && event.ports[0];
  const reply = (message) => {
    try {
      if (port) port.postMessage(message);
    } catch {
      /* The page is gone. */
    }
  };
  if (!data || typeof data !== "object" || event.source?.type !== "window")
    return reply({ type: "none" });
  if (data.type === "release") {
    retiring = true;
    drop();
    return reply({ type: "done" });
  }
  if (data.build !== BUILD || retiring) {
    drop();
    return reply({ type: "refused" });
  }
  const now = Date.now();
  observe(data, now);
  if (data.type === "lock") {
    if (Number.isSafeInteger(data.lockedAt))
      lockedAt = Math.max(lockedAt, data.lockedAt);
    drop();
    return reply({ type: "done" });
  }
  if (data.type === "expire" || expired(now)) {
    drop();
    return reply({ type: "none" });
  }
  if (data.type === "forget") {
    if (typeof data.id === "string") held.delete(data.id.toLowerCase());
    else drop();
    schedule();
    return reply({ type: "done" });
  }
  if (data.type === "hold") {
    if (
      typeof data.id !== "string" ||
      !ACCOUNT.test(data.id) ||
      !(data.key instanceof CryptoKey) ||
      data.key.extractable ||
      !Number.isSafeInteger(data.since) ||
      data.since <= lockedAt
    )
      return reply({ type: "refused" });
    held.set(data.id.toLowerCase(), {
      id: data.id,
      key: data.key,
      since: data.since,
    });
    schedule();
    return reply({ type: "done" });
  }
  if (data.type === "ask") {
    const entry =
      (typeof data.id === "string" && held.get(data.id.toLowerCase())) ||
      latest();
    schedule();
    return reply(
      entry
        ? { type: "entry", id: entry.id, key: entry.key, since: entry.since }
        : { type: "none" },
    );
  }
  reply({ type: "none" });
});
