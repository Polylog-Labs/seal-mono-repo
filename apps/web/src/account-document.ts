/**
 * The account document of the hash-based pool (docs/protocol/ACCOUNT_STATE.md): what the 24 words
 * and the chain can't rebuild, one entry per pool. The account file, the relayer backup, the folder
 * backup and seal-cli's `account export` all carry this document; a device vault keeps one entry of
 * it (storage.ts).
 *
 *   document = { stack: "hash-based", exportedAt, name?, createdAt?, pools: [entry, …] }
 *   entry    = { chainId: "<decimal>", pool: "0x<lowercase>", deployment?, state, app? }
 *   state    = { notes, requests, sent, intents, legs, inFlight, announced, memosScanned }
 *
 * `state` is the SDK's `PositionWalletState` (`@seal-pool/sdk/stark`) as plain JSON: integers as
 * decimal strings, digests and keys as lowercase 0x hex, field elements as numbers. `app` holds the
 * web app's own records of that pool (contacts, activity, …) in the account encoding
 * (account-codec.ts); other clients keep it out of their copy. `deployment` is the web app's name
 * for the pool's deployment.
 *
 * Merging two copies (`mergeDocuments`, `mergePoolStates`) never refuses and needs no history:
 * each record is keyed, two copies of one record combine by fixed rules, and the result does not
 * depend on the order or the number of times copies are merged. Every record is either a fact that
 * never changes (a note's opening, a request's nonce) or moves one way (an in-flight record's state,
 * an intent's cancellation), so a join of the copies loses nothing either holds.
 */
import {
  STACK,
  intentFromWire,
  intentToWire,
  mergeInFlight,
  spendingKeyPk,
  type AnnouncedPayment,
  type InFlightRecord,
  type IntentRecord,
  type LegRecord,
  type PaymentRequest,
  type PendingOpening,
  type PositionWalletState,
  type SentPayment,
  type StoredNote,
  type WireIntent,
} from "@seal-pool/sdk/stark";
import { canonical, type Json } from "./account-codec";
import { AccountFileError } from "./account-file";

export { STACK };

/** One pool's part of the account document. */
export interface PoolEntry {
  chainId: string;
  pool: string;
  /** The web app's deployment of this pool (its storage context). */
  deployment?: string;
  state: PositionWalletState;
  /** The web app's own records of this pool, in the account encoding. */
  app?: Json;
}
export interface AccountDocument {
  stack: typeof STACK;
  exportedAt: number;
  name?: string;
  createdAt?: number;
  pools: PoolEntry[];
}

/** The order of KoalaBear, the field of note secrets and keys. */
const KOALABEAR = 2_130_706_433;
const MAX_UINT128 = (1n << 128n) - 1n;
/** Above what MAX_ACCOUNT_BYTES can hold of any record, so a list never fills before the account. */
const MAX_RECORDS = 100_000;

const damaged = (what: string): never => {
  throw new AccountFileError(`This account file is damaged (${what}).`);
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Fields allowed in an object; `null` reads as absent (another writer may spell it so). */
function fields(value: unknown, allowed: string[], what: string) {
  if (!isRecord(value)) damaged(what);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!allowed.includes(key)) damaged(`${what}: ${key}`);
  return (key: string) => (record[key] === null ? undefined : record[key]);
}
const hex = (bytes: number) => new RegExp(`^0x[0-9a-f]{${bytes * 2}}$`);
const HEX32 = hex(32);
const ADDRESS = hex(20);
const HEX16 = hex(16);
const HEXBYTES = /^0x(?:[0-9a-f]{2})*$/;
const DECIMAL = /^(0|[1-9]\d{0,77})$/;

function digest(value: unknown, what: string) {
  if (typeof value !== "string" || !HEX32.test(value)) damaged(what);
  return value as string;
}
function shares(value: unknown, what: string) {
  if (
    typeof value !== "string" ||
    !DECIMAL.test(value) ||
    BigInt(value) > MAX_UINT128
  )
    damaged(what);
  return value as string;
}
function elements(value: unknown, length: number, what: string) {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    !value.every((x) => Number.isInteger(x) && x >= 0 && x < KOALABEAR)
  )
    damaged(what);
  return [...(value as number[])];
}
function time(value: unknown, what: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 0) damaged(what);
  return value as number;
}
function list<T>(value: unknown, read: (item: unknown) => T, what: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RECORDS) damaged(what);
  return (value as unknown[]).map(read);
}
const optional = <T>(value: unknown, read: (value: unknown) => T) =>
  value === undefined ? undefined : read(value);
/** Drops undefined fields, so a record has only what it holds. */
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as T;

function readPending(value: unknown): PendingOpening {
  const get = fields(value, ["recipientPk", "refundPk", "rho"], "pending");
  return {
    recipientPk: digest(get("recipientPk"), "pending recipientPk"),
    refundPk: digest(get("refundPk"), "pending refundPk"),
    rho: elements(get("rho"), 7, "pending rho"),
  };
}

const NOTE_SOURCES = ["received", "direct", "rfq", "link"] as const;
function readNote(value: unknown): StoredNote {
  const get = fields(
    value,
    ["position", "shares", "cm", "blind", "sk", "pending", "source"],
    "note",
  );
  const source = get("source");
  if (!NOTE_SOURCES.includes(source as StoredNote["source"]))
    damaged("note source");
  const note: StoredNote = defined({
    position: digest(get("position"), "note position"),
    shares: shares(get("shares"), "note shares"),
    cm: digest(get("cm"), "note cm"),
    blind: optional(get("blind"), (b) => elements(b, 7, "note blind")),
    sk: optional(get("sk"), (s) => elements(s, 8, "note sk")),
    pending: optional(get("pending"), readPending),
    source: source as StoredNote["source"],
  });
  if (!note.blind && !note.pending) damaged("note opening");
  // A payment link's key that isn't its note's `recipientPk`'s can't claim it, and the commitment
  // doesn't cover it: it is left out, so a merge keeps another copy's right key and importing the
  // link again restores it.
  if (
    note.sk &&
    note.pending &&
    spendingKeyPk(note.sk) !== note.pending.recipientPk
  ) {
    const { sk: _wrong, ...rest } = note;
    return rest;
  }
  return note;
}

function readRequest(value: unknown): PaymentRequest {
  const get = fields(
    value,
    ["nonce", "pre", "purpose", "position", "until"],
    "request",
  );
  const purpose = get("purpose");
  if (purpose !== "direct" && purpose !== "rfq") damaged("request purpose");
  const nonce = get("nonce");
  if (typeof nonce !== "string" || !HEX16.test(nonce)) damaged("request nonce");
  return defined({
    nonce: nonce as string,
    pre: digest(get("pre"), "request pre"),
    purpose: purpose as PaymentRequest["purpose"],
    position: optional(get("position"), (p) => digest(p, "request position")),
    until: optional(get("until"), (t) => time(t, "request until")),
  });
}

function readSent(value: unknown): SentPayment {
  const get = fields(
    value,
    [
      "kind",
      "position",
      "shares",
      "cm",
      "pending",
      "precommitment",
      "recipientPk",
      "blind",
      "linkSk",
      "memo",
      "tx",
    ],
    "sent payment",
  );
  const kind = get("kind");
  if (kind !== "pending" && kind !== "link" && kind !== "direct")
    damaged("sent kind");
  const memo = get("memo");
  if (memo !== undefined && (typeof memo !== "string" || !HEXBYTES.test(memo)))
    damaged("sent memo");
  return defined({
    kind: kind as SentPayment["kind"],
    position: digest(get("position"), "sent position"),
    shares: shares(get("shares"), "sent shares"),
    cm: digest(get("cm"), "sent cm"),
    pending: optional(get("pending"), readPending),
    precommitment: optional(get("precommitment"), (p) =>
      digest(p, "sent precommitment"),
    ),
    recipientPk: optional(get("recipientPk"), (p) =>
      digest(p, "sent recipientPk"),
    ),
    blind: optional(get("blind"), (b) => elements(b, 7, "sent blind")),
    linkSk: optional(get("linkSk"), (s) => elements(s, 8, "sent linkSk")),
    memo: memo as string | undefined,
    tx: optional(get("tx"), (t) => digest(t, "sent tx")),
  });
}

function readIntent(value: unknown): IntentRecord {
  const get = fields(
    value,
    [
      "id",
      "adapter",
      "intent",
      "nullifiers",
      "receivePre",
      "expiresAt",
      "cancelled",
    ],
    "intent",
  );
  const adapter = get("adapter");
  if (typeof adapter !== "string" || !ADDRESS.test(adapter.toLowerCase()))
    damaged("intent adapter");
  const cancelled = get("cancelled");
  if (
    cancelled !== undefined &&
    cancelled !== "pending" &&
    (typeof cancelled !== "string" || !HEX32.test(cancelled))
  )
    damaged("intent cancelled");
  let intent;
  try {
    intent = intentFromWire(readWireIntent(get("intent")));
  } catch (error) {
    if (error instanceof AccountFileError) throw error;
    damaged("intent terms");
  }
  return defined({
    id: digest(get("id"), "intent id"),
    adapter: (adapter as string).toLowerCase(),
    intent: intent!,
    nullifiers: list(get("nullifiers"), (n) => digest(n, "nullifier"), "nf"),
    receivePre: digest(get("receivePre"), "intent receivePre"),
    expiresAt: time(get("expiresAt"), "intent expiresAt"),
    cancelled: cancelled as string | undefined,
  });
}

/** An intent as JSON (the SDK's `WireIntent`); a whole number may also be a JSON number. */
function readWireIntent(value: unknown): WireIntent {
  const get = fields(value, ["terms", "proof", "pv", "memoHash", "hint"], "i");
  const t = fields(
    get("terms"),
    [
      "sellPosition",
      "sellShares",
      "buyPosition",
      "startAmount",
      "endAmount",
      "auctionStart",
      "auctionEnd",
      "expiresAt",
      "receivePrecommitment",
      "nonce",
    ],
    "intent terms",
  );
  const integer = (x: unknown) => {
    const text = Number.isSafeInteger(x) && (x as number) >= 0 ? String(x) : x;
    if (typeof text !== "string" || !DECIMAL.test(text)) damaged("intent");
    return text as string;
  };
  const proof = get("proof");
  if (typeof proof !== "string" || !HEXBYTES.test(proof)) damaged("proof");
  return {
    terms: {
      sellPosition: digest(t("sellPosition"), "intent sellPosition"),
      sellShares: integer(t("sellShares")),
      buyPosition: digest(t("buyPosition"), "intent buyPosition"),
      startAmount: integer(t("startAmount")),
      endAmount: integer(t("endAmount")),
      auctionStart: integer(t("auctionStart")),
      auctionEnd: integer(t("auctionEnd")),
      expiresAt: integer(t("expiresAt")),
      receivePrecommitment: digest(t("receivePrecommitment"), "intent pre"),
      nonce: digest(t("nonce"), "intent nonce"),
    },
    proof: proof as string,
    pv: list(get("pv"), integer, "intent pv"),
    memoHash: digest(get("memoHash"), "intent memoHash"),
    hint: digest(get("hint"), "intent hint"),
  };
}

function readLeg(value: unknown): LegRecord {
  const get = fields(
    value,
    ["tradeHash", "deadline", "nullifiers", "receives"],
    "RFQ leg",
  );
  return {
    tradeHash: digest(get("tradeHash"), "leg tradeHash"),
    deadline: time(get("deadline"), "leg deadline"),
    nullifiers: list(get("nullifiers"), (n) => digest(n, "nullifier"), "nf"),
    // Absent where its writer didn't know it (seal-cli's `rfq leg`).
    receives:
      get("receives") === undefined
        ? ""
        : digest(get("receives"), "leg receives"),
  };
}

function readAnnounced(value: unknown): AnnouncedPayment {
  const get = fields(
    value,
    ["cm", "position", "shares", "precommitment", "memoHash"],
    "announced payment",
  );
  return {
    cm: digest(get("cm"), "announced cm"),
    position: digest(get("position"), "announced position"),
    shares: shares(get("shares"), "announced shares"),
    precommitment: digest(get("precommitment"), "announced precommitment"),
    memoHash: digest(get("memoHash"), "announced memoHash"),
  };
}

const IN_FLIGHT_STATES = [
  "proved",
  "submitted",
  "broadcast",
  "mined",
  "expired",
  "replaced",
];
const OPERATIONS = [
  "withdraw",
  "transfer",
  "direct",
  "split",
  "claim",
  "reclaim",
  "convert",
  "consolidate",
  "rfq",
];
function readInFlight(value: unknown): InFlightRecord {
  const get = fields(
    value,
    [
      "id",
      "operation",
      "state",
      "createdAt",
      "updatedAt",
      "deadline",
      "nullifiers",
      "commitments",
      "notes",
      "via",
      "quoteId",
      "relayer",
      "transactionHash",
      "replacedBy",
      "request",
      "route",
      "resend",
      "released",
    ],
    "action in flight",
  );
  const text = (key: string) => {
    const item = get(key);
    if (item !== undefined && (typeof item !== "string" || item.length > 200))
      damaged(`in-flight ${key}`);
    return item as string | undefined;
  };
  if (!OPERATIONS.includes(get("operation") as string))
    damaged("in-flight operation");
  if (!IN_FLIGHT_STATES.includes(get("state") as string))
    damaged("in-flight state");
  const via = get("via");
  if (via !== "relayer" && via !== "wallet" && via !== "application")
    damaged("in-flight via");
  const deadline = get("deadline");
  if (typeof deadline !== "string" || !DECIMAL.test(deadline))
    damaged("in-flight deadline");
  const request = get("request");
  if (request !== undefined && !isRecord(request)) damaged("in-flight request");
  const route = get("route");
  if (route !== undefined && route !== "batch") damaged("in-flight route");
  const resend = get("resend");
  if (
    resend !== undefined &&
    (!isRecord(resend) ||
      !isRecord((resend as Record<string, unknown>).witness) ||
      Object.keys(resend).some((k) => k !== "witness" && k !== "refund") ||
      ![undefined, true].includes(
        (resend as Record<string, unknown>).refund as never,
      ))
  )
    damaged("in-flight resend");
  const released = get("released");
  if (released !== undefined && released !== true)
    damaged("in-flight released");
  return defined({
    id: digest(get("id"), "in-flight id"),
    operation: get("operation") as InFlightRecord["operation"],
    state: get("state") as InFlightRecord["state"],
    createdAt: time(get("createdAt"), "in-flight createdAt"),
    updatedAt: time(get("updatedAt"), "in-flight updatedAt"),
    deadline: BigInt(deadline as string),
    nullifiers: list(get("nullifiers"), (n) => digest(n, "nullifier"), "nf"),
    commitments: list(get("commitments"), (c) => digest(c, "cm"), "cm"),
    notes: list(get("notes"), (c) => digest(c, "cm"), "cm"),
    via: via as InFlightRecord["via"],
    quoteId: text("quoteId"),
    relayer: text("relayer"),
    transactionHash: optional(get("transactionHash"), (t) =>
      digest(t, "in-flight transaction"),
    ),
    replacedBy: optional(get("replacedBy"), (t) =>
      digest(t, "in-flight replacedBy"),
    ),
    request: structuredClone(request) as InFlightRecord["request"],
    route: route as InFlightRecord["route"],
    resend: structuredClone(resend) as InFlightRecord["resend"],
    released: released as InFlightRecord["released"],
  });
}

const STATE_FIELDS = [
  "notes",
  "requests",
  "sent",
  "intents",
  "legs",
  "inFlight",
  "announced",
  "memosScanned",
];

/** One pool's state from its JSON, checked field by field. */
export function decodePoolState(
  value: unknown,
  chainId: string,
  pool: string,
): PositionWalletState {
  const get = fields(value, STATE_FIELDS, "pool state");
  const memos = get("memosScanned");
  return {
    stack: STACK,
    chainId,
    pool,
    notes: list(get("notes"), readNote, "notes"),
    requests: list(get("requests"), readRequest, "requests"),
    sent: list(get("sent"), readSent, "sent"),
    intents: list(get("intents"), readIntent, "intents"),
    legs: list(get("legs"), readLeg, "legs"),
    inFlight: list(get("inFlight"), readInFlight, "inFlight"),
    announced: list(get("announced"), readAnnounced, "announced"),
    memosScanned: memos === undefined ? 0 : time(memos, "memosScanned"),
  };
}

/**
 * One pool's state as JSON. A final in-flight record keeps no request: it can never be sent again,
 * and its proof is most of its size.
 */
export function encodePoolState(state: PositionWalletState): Json {
  const json = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (_, item) =>
        typeof item === "bigint" ? item.toString() : item,
      ),
    ) as Json;
  const final = ["mined", "expired", "replaced"];
  return {
    notes: json(state.notes),
    requests: json(state.requests),
    sent: json(state.sent),
    intents: json(
      state.intents.map((record) => ({
        ...record,
        adapter: record.adapter.toLowerCase(),
        intent: intentToWire(record.intent),
      })),
    ),
    legs: json(
      state.legs.map(({ receives, ...leg }) =>
        receives ? { ...leg, receives } : leg,
      ),
    ),
    inFlight: json(
      state.inFlight.map((record) =>
        final.includes(record.state)
          ? { ...record, request: undefined, resend: undefined }
          : record,
      ),
    ),
    announced: json(state.announced),
    memosScanned: state.memosScanned,
  };
}

/** A pool's identity in the document: its chain and address. */
export const poolKey = (chainId: string | number | bigint, pool: string) =>
  `${BigInt(chainId)}:${pool.toLowerCase()}`;

export function readPoolEntry(value: unknown): PoolEntry {
  const get = fields(
    value,
    ["chainId", "pool", "deployment", "state", "app"],
    "pool",
  );
  const chainId = get("chainId");
  const pool = get("pool");
  const deployment = get("deployment");
  if (
    typeof chainId !== "string" ||
    !/^[1-9]\d{0,19}$/.test(chainId) ||
    typeof pool !== "string" ||
    !ADDRESS.test(pool) ||
    (deployment !== undefined &&
      (typeof deployment !== "string" || deployment.length > 200))
  )
    damaged("pool");
  const app = get("app");
  if (app !== undefined && !isRecord(app)) damaged("app records");
  return defined({
    chainId: chainId as string,
    pool: pool as string,
    deployment: deployment as string | undefined,
    state: decodePoolState(get("state"), chainId as string, pool as string),
    app: app as Json | undefined,
  });
}

export function encodePoolEntry(entry: PoolEntry): Json {
  return defined({
    chainId: entry.chainId,
    pool: entry.pool,
    deployment: entry.deployment,
    state: encodePoolState(entry.state),
    app: entry.app,
  }) as Json;
}

/** The document a file or backup opened to, checked. */
export function readAccountDocument(value: unknown): AccountDocument {
  const get = fields(
    value,
    ["stack", "exportedAt", "name", "createdAt", "pools"],
    "account",
  );
  if (get("stack") !== STACK) damaged("stack");
  const name = get("name");
  if (
    name !== undefined &&
    (typeof name !== "string" || !name.trim() || name.length > 64)
  )
    damaged("name");
  const pools = list(get("pools"), readPoolEntry, "pools");
  const keys = new Set(pools.map((p) => poolKey(p.chainId, p.pool)));
  if (keys.size !== pools.length) damaged("a pool listed twice");
  return defined({
    stack: STACK,
    exportedAt: time(get("exportedAt"), "exportedAt"),
    name: name as string | undefined,
    createdAt: optional(get("createdAt"), (t) => time(t, "createdAt")),
    pools,
  });
}

export function encodeAccountDocument(document: AccountDocument): Json {
  return defined({
    stack: STACK,
    exportedAt: document.exportedAt,
    name: document.name,
    createdAt: document.createdAt,
    pools: document.pools.map(encodePoolEntry),
  }) as Json;
}

// ------------------------------------------------------------------------------------- merging

const spell = (value: unknown) =>
  canonical(
    JSON.parse(
      JSON.stringify(value, (_, item) =>
        typeof item === "bigint" ? item.toString() : item,
      ),
    ),
  );
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** The two copies in a fixed order, whatever order they came in. */
const ordered = <T>(a: T, b: T): [T, T] =>
  byText(spell(a), spell(b)) <= 0 ? [a, b] : [b, a];

/**
 * Two copies of one record: every field either holds, and for a field both hold differently, the
 * value of the copy that spells lowest. `rules` decide named fields instead.
 */
function combine<T extends object>(
  a: T,
  b: T,
  rules: Partial<Record<keyof T, (x: unknown, y: unknown) => unknown>> = {},
): T {
  const [x, y] = ordered(a, b) as [
    Record<string, unknown>,
    Record<string, unknown>,
  ];
  const out: Record<string, unknown> = {};
  for (const field of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const rule = rules[field as keyof T];
    const value = rule
      ? rule(x[field], y[field])
      : x[field] === undefined
        ? y[field]
        : x[field];
    if (value !== undefined) out[field] = value;
  }
  return out as T;
}

/** Both lists' records by `key`, two copies of a key combined, in the order of their keys. */
function union<T>(
  a: readonly T[],
  b: readonly T[],
  key: (record: T) => string,
  join: (x: T, y: T) => T,
): T[] {
  const records = new Map<string, T>();
  for (const record of [...a, ...b]) {
    const k = key(record);
    const seen = records.get(k);
    records.set(k, seen === undefined ? record : join(seen, record));
  }
  return [...records.keys()].sort(byText).map((k) => records.get(k)!);
}

const lower = (text: string) => text.toLowerCase();
const max = (x: unknown, y: unknown) =>
  x === undefined
    ? y
    : y === undefined
      ? x
      : Math.max(x as number, y as number);
/** A cancellation moves one way: none, then "pending", then its transaction. */
const cancellation = (x: unknown, y: unknown) => {
  const rank = (c: unknown) => (c === undefined ? 0 : c === "pending" ? 1 : 2);
  if (rank(x) !== rank(y)) return rank(x) > rank(y) ? x : y;
  return x;
};
const known = (x: unknown, y: unknown) => (x ? x : y);
/** The copy of a note that holds more of its opening. */
function joinNote(a: StoredNote, b: StoredNote) {
  const size = (n: StoredNote) => Object.keys(n).length;
  if (size(a) !== size(b)) return size(a) > size(b) ? a : b;
  return ordered(a, b)[0];
}
function joinInFlight(a: InFlightRecord, b: InFlightRecord) {
  const [x, y] = ordered(a, b);
  return mergeInFlight(x, y);
}

/** A stale copy can supply cancellation history, but never restore a discarded proof. */
function joinIntent(a: IntentRecord, b: IntentRecord) {
  const merged = combine(a, b, { cancelled: cancellation });
  if (a.intent.proof === "0x" || b.intent.proof === "0x")
    merged.intent = { ...merged.intent, proof: "0x" };
  return merged;
}

/**
 * Two copies of one pool's state (`PositionWalletState`): every record either copy holds, each
 * kept once. An announced payment goes once its note is held; memos are read again from the
 * lower of the two positions, since what one copy's scan found may be missing from the other.
 */
export function mergePoolStates(
  a: PositionWalletState,
  b: PositionWalletState,
  base?: PositionWalletState,
): PositionWalletState {
  if (poolKey(a.chainId, a.pool) !== poolKey(b.chainId, b.pool))
    throw new Error("These copies belong to different pools.");
  // During a concurrent save, prefer an explicitly re-imported link to the key
  // both writers started with. Independent backups still merge in a fixed order.
  const oldKeys = new Map<string, number[]>();
  for (const { cm, sk } of base?.notes ?? []) {
    if (sk) oldKeys.set(lower(cm), sk);
  }
  const notes = union(
    a.notes,
    b.notes,
    (n) => lower(n.cm),
    (x, y) => {
      const prior = oldKeys.get(lower(x.cm));
      if (prior && x.sk && y.sk) {
        const unchanged = (key: number[]) =>
          key.length === prior.length && key.every((v, i) => v === prior[i]);
        const sameX = unchanged(x.sk);
        if (sameX !== unchanged(y.sk)) return sameX ? y : x;
      }
      return joinNote(x, y);
    },
  );
  const sent = union(
    a.sent,
    b.sent,
    (s) => lower(s.cm),
    (x, y) => combine(x, y, { tx: known }),
  );
  const held = new Set([...notes, ...sent].map((r) => lower(r.cm)));
  return {
    stack: STACK,
    chainId: a.chainId,
    pool: lower(a.pool),
    notes,
    requests: union(
      a.requests,
      b.requests,
      (r) => lower(r.nonce),
      (x, y) => combine(x, y, { until: max }),
    ),
    sent,
    intents: union(a.intents, b.intents, (i) => lower(i.id), joinIntent),
    legs: union(
      a.legs,
      b.legs,
      (l) => lower(l.tradeHash),
      (x, y) => combine(x, y, { receives: known }),
    ),
    inFlight: union(a.inFlight, b.inFlight, (r) => lower(r.id), joinInFlight),
    announced: union(
      a.announced,
      b.announced,
      (r) => lower(r.cm),
      (x, y) => ordered(x, y)[0],
    ).filter((r) => !held.has(lower(r.cm))),
    memosScanned: Math.min(a.memosScanned, b.memosScanned),
  };
}

/**
 * A wallet's save over a slot something else wrote since it last saved (wallet-storage.ts): what
 * the wallet removed since `base` (a cancelled action, an announced payment it imported) stays
 * removed, what it never saw is kept, and the rest is merged.
 */
export function rebasePoolState(
  current: PositionWalletState | undefined,
  base: PositionWalletState | undefined,
  next: PositionWalletState,
): PositionWalletState {
  if (!current) return next;
  const removed = <T>(
    of: (state: PositionWalletState) => T[],
    key: (record: T) => string,
  ) => {
    const kept = new Set(of(next).map(key));
    return new Set(
      base
        ? of(base)
            .map(key)
            .filter((k) => !kept.has(k))
        : [],
    );
  };
  const without = <T>(
    of: (state: PositionWalletState) => T[],
    key: (record: T) => string,
  ) => {
    const gone = removed(of, key);
    return of(current).filter((record) => !gone.has(key(record)));
  };
  const id = (r: { id: string }) => lower(r.id);
  const cm = (r: { cm: string }) => lower(r.cm);
  const trimmed: PositionWalletState = {
    ...current,
    notes: without((s) => s.notes, cm),
    requests: without(
      (s) => s.requests,
      (r) => lower(r.nonce),
    ),
    sent: without((s) => s.sent, cm),
    intents: without((s) => s.intents, id),
    legs: without(
      (s) => s.legs,
      (l) => lower(l.tradeHash),
    ),
    inFlight: without((s) => s.inFlight, id),
    announced: without((s) => s.announced, cm),
    // The wallet's own scan position, unless the slot moved back since (a rebuild).
    memosScanned:
      base && current.memosScanned !== base.memosScanned
        ? Math.min(current.memosScanned, next.memosScanned)
        : next.memosScanned,
  };
  const merged = mergePoolStates(trimmed, next, base);
  merged.memosScanned = trimmed.memosScanned;
  return merged;
}

/**
 * Two copies of the document: each pool's entries merged, `mergeApp` joining the app records
 * (`mergeAppRecords` in storage.ts). It has no default: keeping one copy's app records drops the
 * other's, and an imported wallet's key is in no other place.
 */
export function mergeDocuments(
  a: AccountDocument,
  b: AccountDocument,
  mergeApp: (x: Json | undefined, y: Json | undefined) => Json | undefined,
): AccountDocument {
  const pools = new Map<string, PoolEntry>();
  for (const entry of [...a.pools, ...b.pools]) {
    const key = poolKey(entry.chainId, entry.pool);
    const seen = pools.get(key);
    pools.set(
      key,
      seen
        ? defined({
            chainId: seen.chainId,
            pool: seen.pool,
            deployment: seen.deployment ?? entry.deployment,
            state: mergePoolStates(seen.state, entry.state),
            app: mergeApp(seen.app, entry.app),
          })
        : entry,
    );
  }
  const names = [a.name, b.name].filter((n): n is string => Boolean(n));
  const created = [a.createdAt, b.createdAt].filter(
    (t): t is number => t !== undefined,
  );
  return defined({
    stack: STACK,
    exportedAt: Math.max(a.exportedAt, b.exportedAt),
    name: names.sort(byText)[0],
    createdAt: created.length ? Math.min(...created) : undefined,
    pools: [...pools.keys()].sort(byText).map((key) => pools.get(key)!),
  });
}

/** Whether a pool's state holds anything the words and the chain can't give back. */
export function holdsRecords(state: PositionWalletState | undefined) {
  return Boolean(
    state &&
      (state.notes.length ||
        state.requests.length ||
        state.sent.length ||
        state.intents.length ||
        state.legs.length ||
        state.inFlight.length ||
        state.announced.length),
  );
}
