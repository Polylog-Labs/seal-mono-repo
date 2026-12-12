import { en } from "../../shared/i18n/core";
import { admittedFetch } from "@seal-pool/sdk";
import {
  BACKUP_FORMAT,
  assertBackupFits,
  backupFromBase64,
  openBackup,
  signedWrite,
  type BackupKeys,
  type SignedWrite,
} from "./account-backup-crypto";
import { secureRelayer } from "./config";
import { readRelayerStats, savedUserRelayers } from "./relayer-pool";
import type { Config } from "./types";

/**
 * Talks to the relayers that keep encrypted backups: every relayer the deployment names and
 * every one the user added. Peers a relayer names are ignored: a relayer must not choose where
 * copies of the account go. Each copy is its own slot (account-backup-crypto): a relayer sees
 * fixed-size ciphertext under IDs it can't link, and nothing that names the account.
 *
 * Copies are written in slot order 0, 1, 2, … (the next slot is remembered on this device, and
 * found again by a scan after a restore). This device erases its own copies older than its newest
 * RETAINED on each relayer. A relayer joining or losing its previous copy starts at a power
 * of two, so that relayer's copies start where a restore looks even
 * if every earlier slot was on relayers that are gone. A restore finds each run of copies from
 * slot 0 and from every power of two (a search that doubles, then halves), then reads each
 * backwards and merges every copy it finds.
 */

type Fetch = typeof fetch;
const MAX_RELAYERS = 10;
/** This device's copies kept on relayers; older ones are erased. */
export const RETAINED = 3;
/** Slots past the first missing one a restore still checks (a copy every relayer lost). */
export const GAP = 4;
/** A restore stops reading backwards after this many slots in a row without an authenticated copy or erase marker. */
const RUN = 32;
/** The highest power of two a run of copies starts at. */
const MAX_ANCHOR = 2 ** 32;
/** Slots a restore asks about at once. */
const LOOKUPS = 4;
/** A slot's key signs at most this many different writes (see account-backup-crypto). */
const SIGNATURES = 2;
const MAX_ERASE = 64;

const origin = (value: unknown, allowLoopback: boolean) => {
  try {
    const url = new URL(String(value));
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !["", "/"].includes(url.pathname) ||
      // HTTPS, a Tor/IPFS mirror's own origin (it serves the relayer API), or
      // loopback for a local deployment.
      !(
        secureRelayer(url) ||
        (url.protocol === "http:" && loopback && allowLoopback)
      )
    )
      return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
};

async function readJson(response: Response, max: number) {
  const text = await response.text();
  if (text.length > max) throw new Error("Relayer response too large.");
  return JSON.parse(text);
}

/** The deployment and local settings only. Saving a recovery file never probes a server. */
export function configuredBackupRelayers(config: Config) {
  const local = Boolean((config as { local?: boolean }).local);
  const listed = [
    config.relayerUrl,
    ...(config.relayers ?? []),
    ...savedUserRelayers(config),
  ];
  const relayers: string[] = [];
  for (const value of listed) {
    const url = value && origin(value, local);
    if (url && !relayers.includes(url) && relayers.length < MAX_RELAYERS)
      relayers.push(url);
  }
  return relayers;
}

/** Check the listed origins for backup support. Keep an unresponsive origin for a retry. */
export async function backupRelayers(config: Config, request: Fetch = fetch) {
  const kept = await Promise.all(
    configuredBackupRelayers(config).map(async (relayer) => {
      try {
        const response = await request(`${relayer}/archive/backup/info`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) return response.status === 404 ? undefined : relayer;
        const info = await readJson(response, 65_536);
        return info?.format === BACKUP_FORMAT ? relayer : undefined;
      } catch {
        return relayer; // Briefly down: still one to try.
      }
    }),
  );
  return kept.filter((relayer): relayer is string => Boolean(relayer));
}

/**
 * The relayers that carried this browser's actions: the deployment's own (intents and
 * deliveries) and every pooled relayer that was handed an action (it broadcast, stalled or
 * refused one; relayer-pool's local stats, kept two weeks).
 */
export function submittingRelayers(config: Config): Set<string> {
  const local = Boolean((config as { local?: boolean }).local);
  const used = new Set<string>();
  const primary = config.relayerUrl && origin(config.relayerUrl, local);
  if (primary) used.add(primary);
  for (const [url, stats] of Object.entries(readRelayerStats(config))) {
    const relayer = origin(url, local);
    if (relayer && stats.broadcasts + stats.stalls + stats.refusals > 0)
      used.add(relayer);
  }
  return used;
}

/**
 * Where uploads and erasures go: never a relayer that submitted this browser's recent actions,
 * when another keeps backups, so no relayer sees both an address's actions and its backup
 * traffic. With only submitting relayers, any but the deployment's own; with one relayer, it.
 */
export function backupTargets(config: Config, relayers: string[]) {
  const used = submittingRelayers(config);
  const others = relayers.filter((relayer) => !used.has(relayer));
  if (others.length) return others;
  const local = Boolean((config as { local?: boolean }).local);
  const primary = config.relayerUrl && origin(config.relayerUrl, local);
  const secondary = relayers.filter((relayer) => relayer !== primary);
  return secondary.length ? secondary : relayers;
}

export type SlotRead =
  | { state: "stored"; text: string; savedAt: number }
  | { state: "erased" }
  | { state: "missing" }
  /** A copy these words don't open, or an erase claim without their token. */
  | { state: "invalid" }
  | { state: "unreachable" };
const present = (read: SlotRead) =>
  read.state === "stored" || read.state === "erased";

/** One relayer's answer for slot `index`, checked against the words. */
export async function readSlot(
  relayer: string,
  keys: BackupKeys,
  index: number,
  request: Fetch = fetch,
  local = false,
): Promise<SlotRead> {
  const id = await keys.slot(index);
  let response: Response;
  try {
    response = await request(
      `${relayer}/archive/backup/${id}${local ? "?local" : ""}`,
      {
        signal: AbortSignal.timeout(60_000),
      },
    );
  } catch {
    return { state: "unreachable" };
  }
  if (response.status === 404) return { state: "missing" };
  if (!response.ok) return { state: "unreachable" };
  try {
    const value = await readJson(response, 2_000_000);
    if (value?.id !== id) return { state: "invalid" };
    if (value.state === "erased")
      return value.token === (await keys.eraseToken(index))
        ? { state: "erased" }
        : { state: "invalid" };
    if (value.state !== "stored") return { state: "invalid" };
    const opened = await openBackup(
      keys,
      { index, id },
      backupFromBase64(value.data),
    );
    return { state: "stored", ...opened };
  } catch {
    return { state: "invalid" };
  }
}

/** Every relayer's answer for each slot, asked once. */
function slotReader(
  keys: BackupKeys,
  relayers: string[],
  request: Fetch,
  recover = false,
) {
  const unavailable = new Set<string>();
  const offline = new Set<string>();
  const readFrom = async (url: string, index: number): Promise<SlotRead> => {
    if (offline.has(url)) return { state: "unreachable" };
    let read = await readSlot(url, keys, index, request);
    if (recover && read.state === "unreachable") {
      await new Promise((resolve) => setTimeout(resolve, 250));
      read = await readSlot(url, keys, index, request);
    }
    if (recover && read.state === "unreachable") offline.add(url);
    if (recover && (read.state === "invalid" || read.state === "unreachable"))
      unavailable.add(url);
    return read;
  };
  const reads = new Map<number, Promise<SlotRead[]>>();
  const look = (index: number) => {
    let read = reads.get(index);
    if (!read) {
      read = Promise.all(relayers.map((relayer) => readFrom(relayer, index)));
      reads.set(index, read);
    }
    return read;
  };
  const exists = async (index: number) => (await look(index)).some(present);
  return { look, exists, unavailable };
}

/**
 * The first slot from `start` that no relayer has, assuming every slot before `start` exists.
 * Copies are written in order and erasing leaves a marker, so slots exist up to some point and
 * not after: the search doubles until a slot is missing, then halves. A few slots past it are
 * checked too, in case every relayer lost one copy.
 */
export async function findEnd(
  exists: (index: number) => Promise<boolean>,
  start = 0,
): Promise<number> {
  let low = start - 1;
  let high = start;
  for (let step = 1; await exists(high); step *= 2) {
    low = high;
    high = low + step;
  }
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (await exists(middle)) low = middle;
    else high = middle;
  }
  for (let next = high + 1; next <= high + GAP; next++)
    if (await exists(next)) return findEnd(exists, next + 1);
  return high;
}

/**
 * The ends of every run of copies some relayer has, lowest first. Runs start at slot 0 and at
 * powers of two: a relayer that joins after others holds nothing below its first (`nextAnchor`).
 * A run ends before the next one starts, and one read of the slot before it tells whether they join
 * up, so a restore stays far below a relayer's per-minute request limit.
 */
export async function findEnds(
  exists: (index: number) => Promise<boolean>,
): Promise<number[]> {
  const starts = [0];
  for (let anchor = 1; anchor <= MAX_ANCHOR; anchor *= 2 ** LOOKUPS) {
    const batch = Array.from({ length: LOOKUPS }, (_, i) => anchor * 2 ** i);
    const held = await Promise.all(
      batch.map((start) => start <= MAX_ANCHOR && exists(start)),
    );
    starts.push(...batch.filter((_, i) => held[i]));
  }
  const ends: number[] = [];
  for (const [i, start] of starts.entries()) {
    const next = starts[i + 1];
    if (next === undefined) ends.push(await findEnd(exists, start));
    else if (!(await exists(next - 1))) {
      let low = start - 1;
      let high = next - 1;
      while (high - low > 1) {
        const middle = low + Math.floor((high - low) / 2);
        if (await exists(middle)) low = middle;
        else high = middle;
      }
      if (high > 0) ends.push(high);
    }
  }
  return ends;
}

/** The first power of two from `index`, where the next run starts; `index` itself past the last. */
export function nextAnchor(index: number): number {
  let anchor = 1;
  while (anchor < index) anchor *= 2;
  return anchor <= MAX_ANCHOR ? anchor : index;
}

/** What this device remembers about its relayer copies. Slot numbers and nothing else. */
export interface BackupLog {
  format: "seal-backup-log";
  version: 2;
  /** The next slot to write. */
  next: number;
  /** Slots this device stored, oldest first, with the relayers that stored them. */
  own: OwnCopy[];
  /** Older copies of this device still to be erased, from the relayers that still hold them. */
  erase: OwnCopy[];
  /** How many different writes each recent slot's key has signed. */
  signed: Record<string, number>;
  /** The signed write a relayer has yet to store: sent again unchanged. */
  pending?: SignedWrite;
}
export interface OwnCopy {
  index: number;
  relayers: string[];
}
/** Where an account's log is kept, beside the account in IndexedDB. */
export const backupLogKey = (address: string) =>
  `seal:backup-log:${address.toLowerCase()}`;
/** The log of an account with no copies to find, or of one whose next slot was searched for. */
export const newBackupLog = (next = 0): BackupLog => ({
  format: "seal-backup-log",
  version: 2,
  next,
  own: [],
  erase: [],
  signed: {},
});
export interface BackupLogStore {
  read(): Promise<BackupLog | null>;
  write(log: BackupLog): Promise<void>;
}
export function validBackupLog(value: unknown): value is BackupLog {
  const log = value as BackupLog;
  const slots = (list: unknown) =>
    Array.isArray(list) &&
    list.length <= 1_000 &&
    list.every(
      (copy: OwnCopy) =>
        Number.isSafeInteger(copy?.index) &&
        copy.index >= 0 &&
        Array.isArray(copy.relayers) &&
        copy.relayers.every((relayer) => typeof relayer === "string"),
    );
  return (
    !!log &&
    log.format === "seal-backup-log" &&
    log.version === 2 &&
    Number.isSafeInteger(log.next) &&
    log.next >= 0 &&
    slots(log.own) &&
    slots(log.erase) &&
    !!log.signed &&
    typeof log.signed === "object" &&
    (log.pending === undefined ||
      (Number.isSafeInteger(log.pending.index) &&
        /^[0-9a-f]{64}$/.test(log.pending.id) &&
        typeof log.pending.body === "string"))
  );
}

export interface UploadResult {
  /** The slot the copy went to. */
  index: number;
  stored: string[];
  /** Relayers that couldn't take it now. */
  missed: string[];
  full?: string[];
  /** The copy stored was a write signed earlier, not this file: upload again. */
  stale: boolean;
}

export class BackupStoreFullError extends Error {
  constructor() {
    super(
      en(
        "The relayer’s backup storage is full. Save a copy to a folder or file while it retries.",
      ),
    );
  }
}
type Outcome = "stored" | "taken" | "full" | "failed";
async function postWrite(
  relayer: string,
  write: SignedWrite,
  request: Fetch,
  signal?: AbortSignal,
): Promise<Outcome> {
  try {
    const response = await admittedFetch(
      request,
      `${relayer}/archive/backup/${write.id}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: write.body,
        signal,
      },
    );
    if (response.ok) return "stored";
    if (response.status === 507) return "full";
    return response.status === 409 ? "taken" : "failed";
  } catch {
    signal?.throwIfAborted();
    return "failed";
  }
}

/**
 * Erases this device's older copies, only from the relayers that stored them: a relayer that
 * holds another device's copy in the same slot keeps it. A copy stays listed until each answered.
 */
async function eraseOld(keys: BackupKeys, log: BackupLog, request: Fetch) {
  const remaining = log.erase.slice(MAX_ERASE);
  for (const { index, relayers } of log.erase.slice(0, MAX_ERASE)) {
    const [id, token] = await Promise.all([
      keys.slot(index),
      keys.eraseToken(index),
    ]);
    const done = await Promise.all(
      relayers.map(async (relayer) => {
        try {
          const response = await request(
            `${relayer}/archive/backup/${id}/erase`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ token }),
              signal: AbortSignal.timeout(15_000),
            },
          );
          if (response.status === 404) {
            // A lost archive may also have lost the latest copy. Verify it before
            // considering this erase complete. The next upload checks it again.
            const latest = [...log.own]
              .reverse()
              .find((copy) => copy.relayers.includes(relayer));
            return (
              latest !== undefined &&
              (await readSlot(relayer, keys, latest.index, request, true))
                .state === "stored"
            );
          }
          return response.ok || response.status === 403;
        } catch {
          return false;
        }
      }),
    );
    const left = relayers.filter((_, i) => !done[i]);
    if (left.length) remaining.push({ index, relayers: left });
  }
  log.erase = remaining;
}

/**
 * Uploads the account file as a new copy to every given relayer. A write signed earlier that no
 * relayer stored goes first, unchanged; a slot another device filled is skipped.
 */
export async function uploadBackup(
  keys: BackupKeys,
  fileText: string,
  relayers: string[],
  {
    store,
    request = fetch,
    signal,
    now = Date.now,
  }: {
    store: BackupLogStore;
    request?: Fetch;
    signal?: AbortSignal;
    now?: () => number;
  },
): Promise<UploadResult> {
  if (!relayers.length)
    throw new Error("No relayer keeps backups for this network.");
  assertBackupFits(new TextEncoder().encode(fileText).length);
  const reader = () => slotReader(keys, relayers, request).exists;
  let log = await store.read();
  log ??= newBackupLog((await findEnds(reader())).at(-1) ?? 0);
  const history = log.own;
  const nextIndex = log.pending?.index ?? log.next;
  const verified = await Promise.all(
    relayers.map(async (relayer) => {
      const latest = [...history]
        .reverse()
        .find((copy) => copy.relayers.includes(relayer));
      if (!latest) return undefined;
      const last = await readSlot(relayer, keys, latest.index, request, true);
      if (last.state !== "stored" || nextIndex - latest.index <= GAP)
        return last.state;
      // A returning archive can still hold its old copy after missing an entire run.
      // Join a discoverable anchor unless the preceding slot connects the new run.
      const preceding = await readSlot(
        relayer,
        keys,
        nextIndex - 1,
        request,
        true,
      );
      return present(preceding) ? "stored" : preceding.state;
    }),
  );
  const needsAnchor = (i: number) =>
    verified[i] === undefined
      ? history.length > 0
      : verified[i] !== "stored" && verified[i] !== "unreachable";
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    const fresh = !log.pending;
    if (!log.pending) {
      let index = log.next;
      while (true) {
        if (relayers.some((_, i) => needsAnchor(i))) {
          if (index > MAX_ANCHOR)
            throw new Error("No discoverable backup slot is available.");
          index = index === 0 ? 0 : nextAnchor(index);
        }
        if ((log.signed[index] ?? 0) < SIGNATURES) break;
        index++;
      }
      log.signed[index] = (log.signed[index] ?? 0) + 1;
      log.pending = await signedWrite(keys, index, fileText, now());
      // Saved before any relayer sees the signature, so a retry sends the same bytes.
      await store.write(log);
    }
    const write = log.pending;
    const outcomes = await Promise.all(
      relayers.map((relayer, i) =>
        verified[i] === "unreachable" ||
        (needsAnchor(i) &&
          write.index !== 0 &&
          (write.index > MAX_ANCHOR || nextAnchor(write.index) !== write.index))
          ? Promise.resolve<Outcome>("failed")
          : postWrite(relayer, write, request, signal),
      ),
    );
    const full = relayers.filter((_, i) => outcomes[i] === "full");
    const stored = relayers.filter((_, i) => outcomes[i] === "stored");
    // A pending non-anchor write may predate a database loss. Its key remains
    // spent. If no target could receive it, make the next write discoverable.
    if (
      !fresh &&
      !stored.length &&
      !outcomes.includes("taken") &&
      relayers.some((_, i) => needsAnchor(i)) &&
      relayers.every(
        (_, i) => needsAnchor(i) || verified[i] === "unreachable",
      ) &&
      write.index > 0 &&
      nextAnchor(write.index) !== write.index
    ) {
      delete log.pending;
      log.next = Math.max(log.next, write.index + 1);
      await store.write(log);
      continue;
    }
    if (stored.length) {
      delete log.pending;
      // A relayer that holds none of this device's recent copies (it joined, or was away) can't be
      // found from slot 0 by itself: the next copy starts a run a restore looks for.
      const joined = !log.own.length && write.index > 0;
      // Where another device's copy holds this slot on some relayer, the slot is shared: this
      // device never erases it, or it would erase that copy too.
      if (
        !outcomes.includes("taken") &&
        !log.own.some((copy) => copy.index === write.index)
      )
        log.own.push({ index: write.index, relayers: stored });
      log.next = Math.max(log.next, write.index + 1);
      if (joined) log.next = nextAnchor(log.next);
      // Count separately on each archive. A missed upload must leave that
      // archive's retained generations intact, even while other archives advance.
      const counts = new Map<string, number>();
      for (const copy of [...log.own].reverse()) {
        const expired = copy.relayers.filter((relayer) => {
          const count = (counts.get(relayer) ?? 0) + 1;
          counts.set(relayer, count);
          return count > RETAINED;
        });
        if (expired.length) {
          log.erase.push({ index: copy.index, relayers: expired });
          copy.relayers = copy.relayers.filter(
            (relayer) => !expired.includes(relayer),
          );
        }
      }
      log.own = log.own.filter((copy) => copy.relayers.length);
      for (const slot of Object.keys(log.signed))
        if (Number(slot) < log.next - 64) delete log.signed[slot];
      await store.write(log);
      await eraseOld(keys, log, request);
      await store.write(log);
      return {
        index: write.index,
        stored,
        missed: relayers.filter((relayer) => !stored.includes(relayer)),
        ...(full.length ? { full } : {}),
        stale: !fresh,
      };
    }
    // A relayer that says the slot is taken must show a copy these words made.
    const taken = relayers.filter((_, i) => outcomes[i] === "taken");
    const used = (
      await Promise.all(
        taken.map((relayer) => readSlot(relayer, keys, write.index, request)),
      )
    ).some(present);
    if (!used && full.length) throw new BackupStoreFullError();
    if (!used) throw new Error("No relayer stored the backup.");
    // Another device wrote this slot: continue after its copies.
    delete log.pending;
    log.next = await findEnd(reader(), write.index + 1);
    await store.write(log);
  }
  throw new Error("No relayer stored the backup.");
}

export interface RestoredBackup {
  text: string;
  /** The copy's slot. */
  version: number;
  /** When the copy was made, from inside it (relayers keep no times); 0 when unknown. */
  storedAt: number;
  relayer: string;
  notes: string[];
}

/**
 * Every copy these words open, from every relayer, newest first: a restore merges them all
 * (union of notes, newest checkpoint per slot), so a copy one relayer missed still contributes.
 */
export async function fetchAllBackups(
  keys: BackupKeys,
  relayers: string[],
  request: Fetch = fetch,
) {
  const { look, exists, unavailable } = slotReader(
    keys,
    relayers,
    request,
    true,
  );
  await look(0);
  const ends = await findEnds(exists);
  const seen = new Set<string>();
  const visited = new Set<number>();
  const restored: RestoredBackup[] = [];
  for (const end of ends.reverse())
    for (let index = end - 1, run = 0; index >= 0 && run < RUN; index--) {
      if (visited.has(index)) break; // A higher run already read from here down.
      visited.add(index);
      const reads = await look(index);
      reads.forEach((read, i) => {
        if (read.state !== "stored") return;
        if (seen.has(read.text)) return;
        seen.add(read.text);
        restored.push({
          text: read.text,
          version: index,
          storedAt: read.savedAt,
          relayer: relayers[i],
          notes: [],
        });
      });
      run = reads.some(present) ? 0 : run + 1;
    }
  return { copies: restored, unavailable: [...unavailable] };
}
