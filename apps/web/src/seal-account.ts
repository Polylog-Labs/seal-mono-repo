/**
 * The open account on the hash-based pool, as the app's screens read it.
 *
 * `SealAccountWallet` wraps the SDK's `PositionWallet` (`@seal-pool/sdk/stark`) and keeps, after
 * each sync, the figures the screens show: the spendable notes of each position, payments to claim,
 * the state of each payment this account sent, its direct payments, intents and actions in flight.
 * Commitments and position ids show as integers, as the screens compare them; the SDK takes them
 * back as 32-byte hex (`hex32`).
 *
 * Nothing here proves or sends on its own: every action is the SDK's, proved in the page's STARK
 * worker and sent by the funding wallet.
 */
import {
  InsufficientSharesError,
  REFUND_DELAY,
  isFinalInFlight,
  reservedByInFlight,
  type InFlightRecord,
  type IntentRequest,
  type IntentTerms,
  type InFlightFunds,
  type PoolPosition,
  type PoolView,
  type PositionPaymentFile,
  type PositionActionRelay,
  type PositionWallet,
  type PreparedIntent,
} from "@seal-pool/sdk/stark";
import { toBeHex, type Provider, type Signer } from "ethers";
import { t } from "../../shared/i18n/core";
import { inFlightCopy, type InFlightHold } from "./position-funds";
import { FundsTooLowError } from "./seal-errors";
import { formatSwapAmount } from "./swap-amount";
import type { AmountRounding } from "./token-amount";
import { convertToAssets, vaultTotals } from "./vault-math";

/** A commitment or position id as the SDK takes it: 32 bytes of lowercase hex. */
export const hex32 = (value: bigint | string) =>
  toBeHex(BigInt(value), 32).toLowerCase();

/** A note this account can spend, or a payment it can claim. */
export interface AccountNote {
  note: { asset: bigint; value: bigint };
  proof: { leaf: bigint };
  /** 0: an ordinary note of this account; 2: a payment to claim. */
  kind: 0 | 2;
  /** The position id, 32-byte hex. */
  position: string;
  /** The commitment, 32-byte hex. */
  cm: string;
  /** The nullifier, 32-byte hex: unlike the commitment, one per note (one deposit address and one
   * amount give one commitment at several leaves). */
  nf: string;
  /** Its leaf index. */
  index: number;
  /** Where it came from: a link, a payment, the account's own words. */
  source: string;
}

/**
 * Where a payment this account sent stands:
 * - `prepared`: not on chain yet;
 * - `pending`: on chain, its receiver may claim it;
 * - `reclaimable`: unclaimed, and a root holding it is seven days old: the sender may take it back;
 * - `consumed`: claimed; `reclaimed`: taken back.
 */
export type SentPaymentState =
  | "prepared"
  | "pending"
  | "reclaimable"
  | "consumed"
  | "reclaimed"
  | "spent_without_event";

export interface OutgoingPayment {
  commitment: bigint;
  file: PositionPaymentFile;
  kind: "pending" | "link";
  asset: bigint;
  value: bigint;
  /** The receiver's spending key, for a payment to an address. */
  recipientPk?: string;
  /** When its sender may take it back (unix seconds), once a root holds it. */
  refundableAt?: number;
  /** When a link stops working (milliseconds), as its sender chose. */
  expiresAt?: number;
  tx?: string;
}
export interface DirectPayment {
  commitment: bigint;
  note: { asset: bigint; value: bigint; precommitment: bigint };
  /** The receiver's `pk`, the key of their SEAL address. */
  recipientPk?: string;
  file: PositionPaymentFile;
  tx?: string;
  delivery: SentDelivery;
}

/**
 * Where a sent payment stands, as of the last sync: `final` once its output is in the pool. Until
 * then its in-flight record says whether it waits in a batch (`batch`) or for its own transaction
 * (`sending`). With neither it never ran: `unsent`.
 */
export type SentDelivery = "final" | "batch" | "sending" | "unsent";

/**
 * One of this account's intents with its status, and its terms as the order screens read them
 * (the same fields of the hash-based adapter's terms; the screens never read the rest).
 */
export type IntentRow = Awaited<
  ReturnType<PositionWallet["intents"]>
>[number] & {
  terms: IntentTerms;
  published: boolean;
  fill?: { transactionHash: string; credit: bigint; block: number };
  /** The notes of this account it sells, by nullifier: one per note, where commitments can repeat. */
  notes: bigint[];
};

const lower = (s: string) => s.toLowerCase();

export class SealAccountWallet {
  readonly sdk: PositionWallet;
  readonly options: {
    provider: Provider;
    pool: string;
    chainId: bigint;
    intents?: string;
    rfq?: string;
    positions: PoolPosition[];
  };
  /**
   * The account's unspent ordinary notes, largest first, as of the last sync: free ones and those
   * an open intent or a live RFQ leg holds. Never those an action in flight spends: they are on
   * their way out, and `inFlightFunds` counts its change in their place.
   */
  spendable: AccountNote[] = [];
  /** What each action in flight spends and makes for the account, as of the last sync. */
  inFlightFunds: InFlightFunds[] = [];
  /** The free ones: what a new action may spend. */
  collectable: AccountNote[] = [];
  /** Payments to this account waiting to be claimed. */
  claimable: AccountNote[] = [];
  /** Each payment this account sent and may still take back, by commitment. */
  paymentStates = new Map<bigint, SentPaymentState>();
  outgoing: OutgoingPayment[] = [];
  directs: DirectPayment[] = [];
  /** The last sync's view of the pool. */
  view?: PoolView;
  /** Nullifiers of the notes open intents and live RFQ legs reserve. A note is named by its
   * nullifier: equal-amount deposits to one deposit address share a commitment at several leaves. */
  private reserved = new Set<string>();
  /** Each held note's commitment, by its nullifier. */
  private nullifiers = new Map<string, string>();
  /** When each committed root was committed, by root and block: it never changes. */
  private rootTimes = new Map<string, bigint>();

  /** `rootTime` of a committed root, read from the pool once. */
  private async rootTime(root: { root: string; block: number }) {
    const key = `${root.root}:${root.block}`;
    const known = this.rootTimes.get(key);
    if (known !== undefined) return known;
    const time = BigInt(await this.sdk.pool.rootTime(root.root));
    // Zero is no commit (a root this RPC has not seen yet): read it again next time.
    if (time > 0n) this.rootTimes.set(key, time);
    return time;
  }

  /** Whether an open intent or a live RFQ leg holds this note. */
  private heldBy(nf: string) {
    const now = this.view?.time ?? 0;
    return (
      this.sdk.state.intents.some(
        (i) => i.expiresAt >= now && i.nullifiers.includes(nf),
      ) ||
      this.sdk.state.legs.some(
        (l) => l.deadline >= now && l.nullifiers.includes(nf),
      )
    );
  }

  constructor(sdk: PositionWallet, provider: Provider) {
    this.sdk = sdk;
    const adapters = sdk.options.adapters ?? {};
    this.options = {
      provider,
      pool: sdk.state.pool,
      chainId: sdk.options.chainId,
      intents: adapters.intent,
      rfq: adapters.rfq,
      positions: sdk.options.positions,
    };
  }

  get pool() {
    return this.sdk.pool;
  }
  get chainTime() {
    return this.sdk.chainTime;
  }
  /** The saved part of the account (docs/protocol/ACCOUNT_STATE.md). */
  get state() {
    return {
      intents: this.sdk.state.intents,
      // As the Activity and in-flight panels read them: commitments and nullifiers as numbers.
      inFlight: this.sdk.state.inFlight.map((r) => ({
        ...r,
        nullifiers: r.nullifiers.map(BigInt),
        commitments: r.commitments.map(BigInt),
        notes: r.notes.map(BigInt),
      })),
      legs: this.sdk.state.legs,
      sent: this.sdk.state.sent,
      requests: this.sdk.state.requests,
      credits: [] as { recoveryHash: string }[],
      accounts: [] as { commitment: bigint; nullifier: bigint }[],
      rfqLegs: [] as never[],
    };
  }
  paymentAddress() {
    return this.sdk.paymentAddress();
  }
  get viewingPublicKey() {
    return this.sdk.viewingPublicKey;
  }
  inFlight(): InFlightRecord[] {
    return this.sdk.state.inFlight;
  }

  /** Reads the pool's new logs and memos, and every figure the screens show. */
  async sync() {
    const view = await this.sdk.sync();
    await this.read(view);
    return view;
  }
  /** Every log again from the deployment, and every memo: a restore from the words. */
  async rebuild() {
    const view = await this.sdk.rebuild();
    await this.read(view);
    return view;
  }

  private async read(view: PoolView) {
    this.view = view;
    const held = this.sdk.notes(view);
    // Match each credited note to the transaction that spent the order’s inputs.
    // A batch can fill several intents for the same position in one transaction.
    this.fills.clear();
    if (this.sdk.state.intents.length) {
      const ordersByInput = new Map(
        this.sdk.state.intents.flatMap((order) =>
          order.nullifiers.map((nf) => [lower(nf), order] as const),
        ),
      );
      const credits = new Map<string, typeof this.sdk.state.intents>();
      const owned = new Set(held.map((note) => note.cm));
      for (const log of view.logs) {
        if (log.event === "Transact") {
          const order = ordersByInput.get(log.nf[0]);
          if (order)
            credits.set(log.tx, [...(credits.get(log.tx) ?? []), order]);
        } else if (log.event === "Deposit" && owned.has(log.cm)) {
          const order = credits
            .get(log.tx)
            ?.find(
              (i) =>
                lower(i.intent.terms.buyPosition) === log.positionId &&
                lower(
                  this.sdk.options.helpers.noteCommitment(
                    log.positionId,
                    log.shares,
                    i.receivePre,
                  ),
                ) === log.cm,
            );
          if (order)
            this.fills.set(lower(order.id), {
              transactionHash: log.tx,
              credit: BigInt(log.amount),
              block: log.block,
            });
        }
      }
    }
    const spendable = new Set<string>();
    for (const position of this.sdk.options.positions)
      for (const n of this.sdk.spendable(view, position.id))
        spendable.add(n.nf);
    const toNote = (n: (typeof held)[number], kind: 0 | 2): AccountNote => ({
      note: { asset: BigInt(n.position), value: n.shares },
      proof: { leaf: BigInt(n.cm) },
      kind,
      position: n.position,
      cm: n.cm,
      nf: n.nf,
      index: n.index,
      source: n.source,
    });
    // Notes an action in flight spends are on their way out, even where an order names them too.
    const leaving = reservedByInFlight(
      this.sdk.state.inFlight,
      BigInt(view.time),
    );
    this.reserved = new Set(
      held
        .filter(
          (n) =>
            n.kind === "note" &&
            !n.spent &&
            n.shares > 0n &&
            !spendable.has(n.nf) &&
            !leaving.has(n.nf) &&
            this.heldBy(n.nf),
        )
        .map((n) => n.nf),
    );
    this.nullifiers = new Map(held.map((n) => [n.nf, n.cm]));
    this.inFlightFunds = this.sdk.inFlightFunds(view);
    const bySize = (a: (typeof held)[number], b: (typeof held)[number]) =>
      a.shares === b.shares ? a.index - b.index : a.shares > b.shares ? -1 : 1;
    const ownNotes = held
      .filter((n) => spendable.has(n.nf) || this.reserved.has(n.nf))
      .sort(bySize);
    this.spendable = ownNotes.map((n) => toNote(n, 0));
    this.collectable = ownNotes
      .filter((n) => spendable.has(n.nf))
      .map((n) => toNote(n, 0));
    // A link this account sent and then cancelled is claimed back with the link's own key: it is
    // still this account's sent payment, never one received. A payment to the account's own
    // address is both: it is collected like one received, or taken back like one sent.
    const sentCms = new Set(this.sdk.state.sent.map((s) => lower(s.cm)));
    const sentLinks = new Set(
      this.sdk.state.sent
        .filter((s) => s.kind === "link")
        .map((s) => lower(s.cm)),
    );
    this.claimable = held
      .filter((n) => !n.spent && !sentLinks.has(n.cm) && this.sdk.maySettle(n))
      .map((n) => toNote(n, 2));
    const refunds = new Map(
      held
        .filter(
          (n) =>
            n.kind === "refundable" ||
            (n.kind === "claimable" && sentCms.has(n.cm)),
        )
        .map((n) => [n.cm, n]),
    );
    const reclaimed = new Set(
      this.sdk.state.inFlight
        .filter(
          (r) =>
            (r.operation === "reclaim" || r.operation === "claim") &&
            r.state === "mined",
        )
        .flatMap((r) => r.notes.map(lower))
        .filter((cm) => sentCms.has(cm)),
    );
    const states = new Map<bigint, SentPaymentState>();
    const outgoing: OutgoingPayment[] = [];
    const directs: DirectPayment[] = [];
    const deliveryOf = (cm: string): SentDelivery => {
      if (view.indexOf(cm) !== undefined) return "final";
      const record = this.sdk.state.inFlight.find(
        (r) =>
          !r.released &&
          !isFinalInFlight(r.state) &&
          r.commitments.some((c) => lower(c) === lower(cm)),
      );
      if (!record) return "unsent";
      return record.route === "batch" ? "batch" : "sending";
    };
    for (const sent of this.sdk.state.sent) {
      const commitment = BigInt(sent.cm);
      const file = this.fileOf(sent);
      if (sent.kind === "direct") {
        directs.push({
          commitment,
          note: {
            asset: BigInt(sent.position),
            value: BigInt(sent.shares),
            precommitment: BigInt(sent.precommitment ?? 0),
          },
          ...(sent.recipientPk ? { recipientPk: sent.recipientPk } : {}),
          file,
          tx: sent.tx,
          delivery: deliveryOf(sent.cm),
        });
        continue;
      }
      const note = refunds.get(lower(sent.cm));
      let refundableAt: number | undefined;
      let state: SentPaymentState;
      if (!note) state = "prepared";
      else if (note.spent)
        state = reclaimed.has(lower(sent.cm)) ? "reclaimed" : "consumed";
      else {
        const root = view.firstRoot(note.index + 1);
        if (root) {
          const committed = await this.rootTime(root).catch(() => undefined);
          if (committed !== undefined)
            refundableAt = Number(committed + REFUND_DELAY);
        }
        state =
          refundableAt !== undefined && refundableAt <= view.time
            ? "reclaimable"
            : "pending";
      }
      states.set(commitment, state);
      outgoing.push({
        commitment,
        file,
        kind: sent.kind,
        asset: BigInt(sent.position),
        value: BigInt(sent.shares),
        recipientPk:
          sent.kind === "pending" ? sent.pending?.recipientPk : undefined,
        refundableAt,
        expiresAt: this.linkExpiries()[lower(sent.cm)],
        tx: sent.tx,
      });
    }
    this.paymentStates = states;
    this.outgoing = outgoing;
    this.directs = directs;
  }

  /** When each link this device made stops working, kept beside the account on this device. */
  private linkExpiries(): Record<string, number> {
    try {
      return JSON.parse(
        localStorage.getItem(`seal-link-expiry:${this.sdk.state.pool}`) ?? "{}",
      ) as Record<string, number>;
    } catch {
      return {};
    }
  }

  /** Keeps when the link holding `commitment` stops working, as its sender chose. */
  linkExpiry(commitment: string, expiresAt: number) {
    try {
      localStorage.setItem(
        `seal-link-expiry:${this.sdk.state.pool}`,
        JSON.stringify({
          ...this.linkExpiries(),
          [lower(commitment)]: expiresAt,
        }),
      );
    } catch {
      // Without storage the link keeps working; only its shown expiry is lost.
    }
    const sent = this.outgoing.find((p) => p.commitment === BigInt(commitment));
    if (sent) sent.expiresAt = expiresAt;
  }

  private fileOf(
    sent: PositionWallet["state"]["sent"][number],
  ): PositionPaymentFile {
    return {
      format: "seal-payment",
      stack: "hash-based",
      chainId: Number(this.sdk.options.chainId),
      pool: this.sdk.state.pool,
      kind: sent.kind,
      position: sent.position,
      shares: sent.shares,
      commitment: sent.cm,
      ...(sent.pending ? { pending: sent.pending } : {}),
      ...(sent.linkSk ? { linkSk: sent.linkSk } : {}),
      ...(sent.precommitment ? { precommitment: sent.precommitment } : {}),
      ...(sent.blind ? { blind: sent.blind } : {}),
      ...(sent.memo ? { memo: sent.memo } : {}),
    };
  }

  /**
   * Whether spending `shares` of `position` (or the `named` notes, by commitment) commits the
   * pool's current root inline: its relayer quote then prices that in (`newRoot`).
   */
  commitsRoot(position: string, shares: bigint, named?: readonly bigint[]) {
    return this.sdk.commitsRoot(hex32(position), shares, named?.map(hex32));
  }
  /** Whether claiming the received payment `note` commits the pool's current root inline. */
  claimCommitsRoot(note: AccountNote) {
    return Boolean(this.view && !this.view.committedRoot(note.index + 1));
  }
  /**
   * Whether spending the payment whose commitment is `commitment` (a payment link, before it is
   * imported) commits the pool's current root inline: no committed root holds it, or the last
   * sync hasn't seen it.
   */
  commitmentCommitsRoot(commitment: bigint) {
    const leaves = this.view?.indicesOf(hex32(commitment)) ?? [];
    return (
      !leaves.length || !this.view!.committedRoot(Math.max(...leaves) + 1)
    );
  }
  /** Notes an open intent or a live RFQ leg holds, by position. */
  heldShares(position: string) {
    const id = BigInt(position);
    return (this.view ? this.sdk.notes(this.view) : [])
      .filter((n) => this.reserved.has(n.nf) && BigInt(n.position) === id)
      .reduce((sum, n) => sum + n.shares, 0n);
  }

  /**
   * The free notes of `position` as of the last sync, each with whether a committed root holds
   * it: a spend of one that none holds names the pool's current root (`newRoot`).
   */
  freeNotes(position: string) {
    const id = BigInt(position);
    return this.collectable
      .filter((n) => n.note.asset === id)
      .map((n) => ({
        cm: n.cm,
        shares: n.note.value,
        index: n.index,
        committed: Boolean(this.view?.committedRoot(n.index + 1)),
      }));
  }

  /**
   * Free inputs in a private quote this wallet proved and that has expired.
   * A recorded leg may have reached the other party, even if the reply never
   * arrived. Live legs still reserve their inputs. Settled inputs are spent.
   *
   * Match by nullifier first. An intent names a commitment, so while a matching
   * copy is free we cannot safely name another free copy with the same commitment.
   */
  rfqExposedNotes(position: string) {
    const exposed = new Set<bigint>();
    const legs = this.sdk.state.legs;
    if (!this.view || !legs.length) return exposed;
    const now = this.view.time;
    const inputs = new Set(
      legs.filter((leg) => leg.deadline < now).flatMap((leg) => leg.nullifiers),
    );
    const id = BigInt(position);
    for (const n of this.collectable)
      if (n.note.asset === id && inputs.has(n.nf)) exposed.add(n.proof.leaf);
    return exposed;
  }

  /** Spendable shares of `position` as of the last sync. */
  shares(position: string) {
    const id = BigInt(position);
    return this.spendable
      .filter((n) => n.note.asset === id)
      .reduce((sum, n) => sum + n.note.value, 0n);
  }

  // ------------------------------------------------------------------ actions

  deposit(signer: Signer, position: string, assets: bigint, minShares: bigint) {
    return this.after(this.sdk.deposit(signer, position, assets, minShares));
  }
  withdraw(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    recipient: string,
    minAssets: bigint,
    relay?: PositionActionRelay,
  ) {
    return this.after(
      this.sdk.withdraw(signer, position, shares, recipient, minAssets, relay),
    );
  }
  transfer(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    to: string | "link",
    relay?: PositionActionRelay,
  ) {
    return this.after(this.sdk.transfer(signer, position, shares, to, relay));
  }
  /** `notes`: its one or two inputs by commitment (`groupPlan`), else they are picked. */
  directSend(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    recipient: string,
    relay?: PositionActionRelay,
    notes?: readonly string[],
  ) {
    return this.after(
      this.sdk.directSend(
        signer,
        position,
        shares,
        recipient,
        relay,
        notes ? { notes: notes.map(hex32) } : {},
      ),
    );
  }
  split(
    signer: Signer | undefined,
    position: string,
    shares: bigint,
    notes?: readonly bigint[],
    relay?: PositionActionRelay,
  ) {
    return this.after(
      this.sdk.split(signer, position, shares, relay, {
        notes: notes?.map(hex32),
      }),
    );
  }
  /** Claims a payment received: `nullifier` names its note when several leaves hold its commitment. */
  claim(
    signer: Signer | undefined,
    commitment: bigint,
    relay?: PositionActionRelay,
    nullifier?: string,
  ) {
    return this.after(
      this.sdk.claim(signer, hex32(commitment), relay, { nullifier }),
    );
  }
  /** Takes back a link this account sent, before anyone claims it, with the link's own key. */
  async cancelLink(
    signer: Signer | undefined,
    commitment: bigint,
    relay?: PositionActionRelay,
  ) {
    const sent = this.sdk.state.sent.find(
      (s) => BigInt(s.cm) === commitment && s.kind === "link",
    );
    if (!sent)
      throw new Error("This link can’t be cancelled from this device.");
    await this.sdk.importPayment(this.fileOf(sent));
    return this.after(this.sdk.claim(signer, hex32(commitment), relay));
  }
  reclaim(
    signer: Signer | undefined,
    commitment: bigint,
    relay?: PositionActionRelay,
  ) {
    return this.after(this.sdk.reclaim(signer, hex32(commitment), relay));
  }
  consolidate(
    signer: Signer | undefined,
    position: string,
    relay?: PositionActionRelay,
  ) {
    return this.after(this.sdk.consolidate(signer, position, relay));
  }
  convert(
    signer: Signer | undefined,
    source: string,
    destination: string,
    shares: bigint,
    minShares: bigint,
    relay?: PositionActionRelay,
  ) {
    return this.after(
      this.sdk.convert(signer, source, destination, shares, minShares, relay),
    );
  }
  async importPayment(file: PositionPaymentFile) {
    const out = await this.sdk.importPayment(file);
    await this.sync();
    return out;
  }
  exportPayment(commitment: bigint) {
    return this.sdk.exportPayment(hex32(commitment));
  }
  async cancelInFlight(id: string) {
    await this.sdk.cancelInFlight(id);
    if (this.view) await this.read(this.view);
  }
  /** A queued batch slot proved again and sent now on the direct route (`relay`). */
  sendNow(id: string, relay: PositionActionRelay) {
    return this.after(this.sdk.sendNow(id, relay));
  }
  /** Follows a queued batch slot until the relayer says it is final. */
  async followBatch(
    id: string,
    relay: Parameters<PositionWallet["followBatch"]>[1],
    options?: Parameters<PositionWallet["followBatch"]>[2],
  ) {
    const status = await this.sdk.followBatch(id, relay, options);
    if (this.view) await this.read(this.view);
    return status;
  }

  // ------------------------------------------------------------------ intents

  private fills = new Map<string, NonNullable<IntentRow["fill"]>>();

  async intents(): Promise<IntentRow[]> {
    await this.sync();
    return this.currentIntents();
  }

  /** Read the order status, fills and reserved notes from one account refresh. */
  currentIntents(): IntentRow[] {
    if (!this.view) return [];
    return this.sdk
      .intentsAt(this.view)
      .filter((row) => !this.discarded.has(lower(row.id)))
      .map((row) => ({
        ...row,
        terms: row.intent.terms,
        published: this.published.has(lower(row.id)),
        fill: this.fills.get(lower(row.id)),
        notes: row.nullifiers
          .filter((nf) => this.nullifiers.has(lower(nf)))
          .map(BigInt),
      }));
  }
  /** Orders never proved that the person removed from the list. */
  private discarded = new Set<string>();
  async discardIntent(id: string) {
    this.discarded.add(lower(id));
  }
  /** Intents a book accepted while this page was open: not sent again. */
  private published = new Set<string>();
  intentPublished(id: string) {
    this.published.add(lower(id));
  }
  /** Intents a book lists that this account placed: already accepted. Returns those it marked. */
  adoptIntents(ids: readonly string[]) {
    const own = new Set(this.sdk.state.intents.map((i) => lower(i.id)));
    const adopted = ids.filter((id) => own.has(lower(id)));
    for (const id of adopted) this.published.add(lower(id));
    return adopted;
  }
  prepareIntent(request: IntentRequest): Promise<PreparedIntent> {
    return this.sdk
      .prepareIntent(request)
      .catch(async (error: unknown) => Promise.reject(await this.said(error)));
  }
  placeIntent(request: IntentRequest, prepared?: PreparedIntent) {
    return this.after(this.sdk.placeIntent(request, { prepared }));
  }
  /**
   * On the hash-based pool an intent is cancelled by spending one of its notes: privately, that is
   * a relayed spend (#573). Until then the funding wallet cancels (`cancelIntent`).
   */
  cancelIntent(signer: Signer, id: string) {
    return this.after(this.sdk.cancelIntent(signer, id));
  }

  /** Every action's figures are read again once it is in. Its failure as a person reads it. */
  private async after<T>(action: Promise<T>): Promise<T> {
    const out = await action.catch(async (error: unknown) =>
      Promise.reject(await this.said(error)),
    );
    await this.sync().catch(() => undefined);
    return out;
  }

  /** `error` in the position's token where the SDK counted shares; any other error as it is. */
  private async said(error: unknown): Promise<unknown> {
    if (!(error instanceof InsufficientSharesError) || !error.position)
      return error;
    return (
      (await this.fundsTooLow(error.position, error.wanted).catch(
        () => undefined,
      )) ?? error
    );
  }

  /**
   * Why `wanted` shares of `position` can't be spent now, in its token: what is free now, and what
   * actions in flight hold of it until they settle (as the forms say it, `inFlightCopy`).
   */
  async fundsTooLow(position: string, wanted: bigint) {
    const p = this.options.positions.find(
      (item) => BigInt(item.id) === BigInt(position),
    );
    if (!p) return undefined;
    const totals = await vaultTotals(this, p.id);
    const assets = (shares: bigint) =>
      shares > 0n ? convertToAssets(totals, shares, "floor") : 0n;
    // What it can spend, down; what it needs, up.
    const named = (units: bigint, rounding: AmountRounding = "down") =>
      `${formatSwapAmount(units, p.decimals, p.symbol, rounding)} ${p.symbol}`;
    const free = assets(
      this.collectable
        .filter((n) => n.note.asset === BigInt(p.id))
        .reduce((sum, n) => sum + n.note.value, 0n),
    );
    const flying = this.inFlightFunds.filter(
      (f) => BigInt(f.position) === BigInt(p.id),
    );
    const hold: InFlightHold = {
      assets: assets(flying.reduce((sum, f) => sum + f.spends, 0n)),
      change: assets(flying.reduce((sum, f) => sum + f.change, 0n)),
      actions: flying.map((f) => ({
        id: f.id,
        batch: f.batch,
        assets: assets(f.spends),
      })),
    };
    return new FundsTooLowError(
      hold.assets > 0n
        ? inFlightCopy(hold, free, {
            verb: "Spend",
            symbol: p.symbol,
            named,
          }).join(" ")
        : t("This needs {wanted}; you can spend up to {free} now.", {
            wanted: named(assets(wanted), "up"),
            free: named(free),
          }),
    );
  }
}

/** Records still waiting for the chain. */
export const openInFlight = (records: readonly InFlightRecord[]) =>
  records.filter((r) => !isFinalInFlight(r.state));
