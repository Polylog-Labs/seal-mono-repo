//! An open account: its keys, its wallet file, the pool's view, the notes it holds, and the
//! proving and submission every spending command shares.

use std::{
    collections::{BTreeMap, HashSet},
    time::Instant,
};

use alloy::{
    primitives::{Address, B256, Bytes, TxKind, U256},
    signers::local::Secp256k1Signer,
    sol_types::SolCall,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use p3_field::PrimeField32;
use seal_client::{
    codec::{digest_of, tree_of},
    consolidate::{ConsolidateRequest, Consolidated, consolidate, consolidate_calldata},
    membership::Membership,
    notes::{NoteFile, PendingOpening, Position, Spend},
    transact::{
        DerivedPayment, FromWords, Proved, TransactRequest, Transacted, pool_calldata, transact,
    },
};
use seal_core::{
    F,
    config::P100T,
    hash::{Digest, digest_word},
    keys::{Account, Op, PoolAccount},
    note::{Owner, Sk, commitment, pk},
    recover::{Opening, rebuild},
    statement::{Scope, TransactCtx, scope},
    verify::{verify_consolidate, verify_transact},
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::{
    abi::SealPool,
    chain::{Chain, View, id_of, position_hex, recover_logs},
    memo,
    rpc::Signed,
    store::{Depositing, Event, NoteRecord, PendingRecord, State, Store},
    util::rng,
    words,
    xwing::SecretKey,
};

mod holds;
pub(crate) use holds::pending_holds;

/// Seconds a proof stays valid after the latest block.
pub const EXPIRY_SECONDS: u64 = 3600;
/// How long past its expiry, in chain time, a payment that did not land keeps its records, as the
/// app's `SENT_GRACE_SECONDS`: one RPC missing a log must not delete the only copy of an opening.
pub const SENT_GRACE_SECONDS: u64 = 86_400;

/// The account's keys: derived from its words, or a raw spending key.
pub enum Keys {
    Words {
        account: PoolAccount,
        viewing: Box<SecretKey>,
        deposit_key: Zeroizing<[u8; 32]>,
        vault: Zeroizing<[u8; 32]>,
    },
    Raw {
        sk: Sk,
    },
}

impl Keys {
    pub fn from_words(words: &str, chain_id: u64, pool: Address) -> Result<Self> {
        let root = Account::from_words(words).map_err(|e| anyhow!("{e}"))?;
        Ok(Keys::Words {
            account: PoolAccount::new(&root, chain_id, pool.0.0),
            viewing: Box::new(memo::viewing_key(&root.viewing)),
            deposit_key: Zeroizing::new(root.deposit_address),
            vault: words::vault_key(words)?,
        })
    }

    pub fn sk(&self) -> Sk {
        match self {
            Keys::Words { account, .. } => account.sk,
            Keys::Raw { sk } => *sk,
        }
    }

    pub fn pk(&self) -> Digest {
        pk(&self.sk())
    }

    pub fn account(&self) -> Option<&PoolAccount> {
        match self {
            Keys::Words { account, .. } => Some(account),
            Keys::Raw { .. } => None,
        }
    }

    pub fn words_account(&self) -> Result<&PoolAccount> {
        self.account()
            .context("this command needs an account of 24 words, not a raw key")
    }
}

/// What a held note is to the account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// An ordinary note of the account's key.
    Note,
    /// A pending payment the account may claim.
    Claimable,
    /// A pending payment the account sent, refundable after its delay.
    Refundable,
}

/// A note the account holds, found among the pool's leaves.
#[derive(Clone, Debug)]
pub struct Owned {
    pub file: NoteFile,
    pub id: U256,
    pub shares: u128,
    pub index: u32,
    pub cm: Digest,
    pub nf: Digest,
    pub spent: bool,
    pub kind: Kind,
    pub source: &'static str,
}

/// An indexed commitment distinguishes two identical deposit address credits.
/// Checking both fields also rejects a replacement leaf after a reorganization.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct NoteRef {
    pub index: u32,
    pub commitment: B256,
}

impl From<&Owned> for NoteRef {
    fn from(note: &Owned) -> Self {
        Self {
            index: note.index,
            commitment: b256(&note.cm),
        }
    }
}

impl std::str::FromStr for NoteRef {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self> {
        let (index, cm) = s.split_once(':').context("use LEAF:COMMITMENT")?;
        Ok(Self {
            index: index.parse()?,
            commitment: b256(&parse_digest(cm)?),
        })
    }
}

impl std::fmt::Display for NoteRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{:#x}", self.index, self.commitment)
    }
}

impl Owned {
    pub fn json(&self, reserved: bool) -> Value {
        json!({"position": position_hex(self.id), "commitment": dec(&self.cm),
            "shares": self.shares.to_string(), "reserved": reserved, "leafIndex": self.index})
    }
}

/// A digest as the decimal `uint256` of its `bytes32` (the relayer's form).
pub fn dec(d: &Digest) -> String {
    U256::from_be_bytes(digest_word(d)).to_string()
}

pub fn b256(d: &Digest) -> B256 {
    B256::from(digest_word(d))
}

pub fn digest(b: B256) -> Result<Digest> {
    digest_of(&b.0)
}

/// A `uint256` in decimal or 0x hex.
pub fn parse_uint(text: &str) -> Result<U256> {
    let t = text.trim();
    match t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        Some(h) => U256::from_str_radix(h, 16),
        None => U256::from_str_radix(t, 10),
    }
    .map_err(|_| anyhow!("invalid decimal or hexadecimal number"))
}

/// A digest given as a decimal or hex `uint256`.
pub fn parse_digest(text: &str) -> Result<Digest> {
    digest(B256::from(parse_uint(text)?))
}

/// A position: its id (decimal or hex), a token address for its idle position, `eth`, and an
/// optional `:idle` or `:aave` suffix.
pub fn parse_position(text: &str) -> Result<U256> {
    let (base, mode) = match text.rsplit_once(':') {
        Some((b, "aave")) => (b, Some(1u8)),
        Some((b, "idle")) => (b, Some(0)),
        Some(_) => bail!("a position is an id, a token address, or TOKEN:idle / TOKEN:aave"),
        None => (text, None),
    };
    let mut id = if base.eq_ignore_ascii_case("eth") {
        U256::ZERO
    } else {
        parse_uint(base)?
    };
    if let Some(m) = mode {
        ensure!(id >> 160 == U256::ZERO, "give a token address with :{text}");
        id |= U256::from(m) << 160;
    }
    crate::chain::position_of(id)?;
    Ok(id)
}

/// The public values as the verifier reads them.
pub fn pv_u32(pv: &[F]) -> Vec<u32> {
    pv.iter().map(|x| x.as_canonical_u32()).collect()
}

pub fn pv_words<const N: usize>(pv: &[F]) -> Result<[U256; N]> {
    let v: Vec<U256> = pv
        .iter()
        .map(|x| U256::from(x.as_canonical_u32()))
        .collect();
    v.try_into().map_err(|_| anyhow!("{N} public values"))
}

/// A note file of the account's key, or of `sk`, from a stored record.
fn record_file(keys: &Keys, r: &NoteRecord, pos: Position, shares: u128) -> Result<NoteFile> {
    let sk = match r.sk {
        Some(sk) => canonical(sk)?,
        None => keys.sk(),
    };
    let pending = r.pending.map(|p| opening(&p)).transpose()?;
    let blind = match (r.blind, &pending) {
        (Some(b), _) => canonical(b)?,
        (None, Some(_)) => [F::new(0); 7],
        (None, None) => bail!("a stored note without its blinding"),
    };
    Ok(NoteFile {
        sk,
        owner: Owner { pk: pk(&sk), blind },
        note: Some((pos, shares)),
        pending,
        deposit_hint: None,
    })
}

pub fn canonical<const N: usize>(xs: [u32; N]) -> Result<[F; N]> {
    ensure!(
        xs.iter().all(|&x| x < F::ORDER_U32),
        "a non-canonical field element"
    );
    Ok(xs.map(F::new))
}

pub fn elements<const N: usize>(xs: &[F; N]) -> [u32; N] {
    xs.map(|x| x.as_canonical_u32())
}

pub fn opening(p: &PendingRecord) -> Result<PendingOpening> {
    Ok(PendingOpening {
        recipient_pk: digest(p.recipient_pk)?,
        refund_pk: digest(p.refund_pk)?,
        rho: canonical(p.rho)?,
    })
}

pub fn pending_record(p: &PendingOpening) -> PendingRecord {
    PendingRecord {
        recipient_pk: b256(&p.recipient_pk),
        refund_pk: b256(&p.refund_pk),
        rho: elements(&p.rho),
    }
}

/// A proof made and checked: the time it took.
pub struct Timed<T> {
    pub value: T,
    pub seconds: f64,
}

pub struct Wallet {
    pub chain: Chain,
    store: Store,
    pub state: State,
    pub signer: Secp256k1Signer,
    pub keys: Keys,
    pub scope: Scope,
}

impl Wallet {
    pub fn new(
        chain: Chain,
        store: Store,
        state: State,
        signer: Secp256k1Signer,
        keys: Keys,
    ) -> Self {
        let scope = scope(chain.chain_id(), &chain.pool.0.0);
        Self {
            chain,
            store,
            state,
            signer,
            keys,
            scope,
        }
    }

    pub fn save(&self) -> Result<()> {
        self.store.save(&self.state)
    }

    pub fn pool_bytes(&self) -> [u8; 20] {
        self.chain.pool.0.0
    }

    /// Reads new logs, records what landed of what this wallet sent, saves them, and returns the
    /// pool's view.
    pub async fn sync(&mut self) -> Result<View> {
        let view = self.chain.sync(&mut self.state).await?;
        self.settle(&view)?;
        self.save()?;
        Ok(view)
    }

    /// Drops the logs read so far, so that the next sync reads every log from the deployment
    /// block again. Nothing else in the wallet changes.
    pub fn rescan(&mut self) {
        self.state.cursor = None;
        self.state.logs.clear();
    }

    /// The transaction that put commitment `cm` in the pool, from the saved logs.
    pub fn landed(&self, cm: B256) -> Option<B256> {
        self.state.logs.iter().find_map(|l| match &l.event {
            Event::Transact { cm: c, .. } if c.contains(&cm) => Some(l.tx),
            Event::Deposit { cm: c, .. } | Event::Consolidate { cm: c, .. } if *c == cm => {
                Some(l.tx)
            }
            _ => None,
        })
    }

    /// Records what landed of the payments and raw-key deposits this wallet sent without seeing
    /// them land: a payment's `sent` record gets its transaction, a deposit becomes a note. A
    /// payment that can no longer land, reverted or not, loses its records `SENT_GRACE_SECONDS`
    /// after its expiry, and a deposit `SENT_GRACE_SECONDS` after another transaction that landed
    /// used its nonce (`Depositing::superseded`).
    fn settle(&mut self, view: &View) -> Result<()> {
        let now = view.head_time();
        let mut gone = Vec::new();
        for s in self.state.sending.clone() {
            let landed = self.landed(s.cm);
            if let Some(tx) = landed
                && let Some(r) = self.state.sent.iter_mut().find(|r| r.cm == s.cm)
            {
                r.tx.get_or_insert(tx);
            }
            if now > s.expiry.saturating_add(SENT_GRACE_SECONDS) {
                self.state.sending.retain(|x| x.cm != s.cm);
                if landed.is_none() {
                    gone.push(s.cm);
                }
            }
        }
        self.state.sent.retain(|r| !gone.contains(&r.cm));
        for mut d in std::mem::take(&mut self.state.depositing) {
            if let Some(note) = self.deposited(view, &d)? {
                self.state.add_note(note);
            } else if !d.superseded(&view.nonces, now) {
                self.state.depositing.push(d);
            }
        }
        Ok(())
    }

    /// The note a raw-key deposit made, once a `Deposit` log of its position holds the
    /// commitment of its blinding and that log's shares, whichever transaction carried it: a
    /// replacement of the one this wallet signed carries it under another hash.
    fn deposited(&self, view: &View, d: &Depositing) -> Result<Option<NoteRecord>> {
        let id = U256::from_be_bytes(d.position.0);
        let Ok(listed) = view.listed(id) else {
            return Ok(None);
        };
        let mut record = NoteRecord {
            position: d.position,
            shares: String::new(),
            cm: B256::ZERO,
            blind: Some(d.blind),
            sk: None,
            pending: None,
            source: "deposit".into(),
        };
        // The owner's precommitment, and the asset, are the same whatever the shares.
        let pre = record_file(&self.keys, &record, listed.position, 0)?.pre();
        let asset = listed.position.asset();
        for log in &self.state.logs {
            let Event::Deposit {
                position,
                cm,
                shares,
                ..
            } = &log.event
            else {
                continue;
            };
            let Ok(n) = u128::try_from(*shares) else {
                continue;
            };
            if *position == id && b256(&commitment(&pre, &asset, n)) == *cm {
                record.shares = n.to_string();
                record.cm = *cm;
                return Ok(Some(record));
            }
        }
        Ok(None)
    }

    /// Observe a concurrent CLI writer. The chain sync below updates only
    /// memory. Stop if the original wallet was removed or replaced.
    pub async fn snapshot(&mut self) -> Result<View> {
        let mut fresh = self.store.load()?;
        ensure!(
            fresh.secret.is_some() && fresh.secret == self.state.secret,
            "the selected wallet changed"
        );
        if self.state.cursor.as_ref().map(|c| c.block) > fresh.cursor.as_ref().map(|c| c.block) {
            // Retain newer public logs, never the previous private records.
            // Chain::sync rechecks the chosen cursor for reorgs on each read.
            fresh.logs = std::mem::take(&mut self.state.logs);
            fresh.cursor = self.state.cursor.take();
        }
        self.state = fresh;
        self.chain.sync(&mut self.state).await
    }

    /// Every note the account holds or sent and may refund, spent or not.
    pub fn notes(&self, view: &View) -> Result<Vec<Owned>> {
        let key =
            |asset: &[F]| -> Vec<u32> { asset.iter().map(|x| x.as_canonical_u32()).collect() };
        let assets: BTreeMap<Vec<u32>, (U256, Position)> = view
            .positions
            .iter()
            .map(|l| (key(&l.position.asset()), (l.id, l.position)))
            .collect();
        let pos_of = |asset: &[F]| -> Option<(U256, Position)> { assets.get(&key(asset)).copied() };
        let mut out: BTreeMap<u32, Owned> = BTreeMap::new();
        if let Some(account) = self.keys.account() {
            let listed: Vec<_> = view.positions.iter().map(|l| l.position.asset()).collect();
            let rebuilt = rebuild(account, &listed, &recover_logs(&self.state.logs)?)
                .map_err(|e| anyhow!("rebuild: {e}"))?;
            for k in rebuilt.kept {
                let Some((id, pos)) = pos_of(&k.opening.asset()) else {
                    continue;
                };
                let (file, kind, source) = match k.opening {
                    Opening::Note(n) => (
                        NoteFile {
                            sk: account.sk,
                            owner: n.owner,
                            note: Some((pos, n.shares)),
                            pending: None,
                            deposit_hint: None,
                        },
                        Kind::Note,
                        "words",
                    ),
                    Opening::Pending(p) => (
                        NoteFile {
                            sk: account.sk,
                            owner: Owner {
                                pk: account.pk,
                                blind: [F::new(0); 7],
                            },
                            note: Some((pos, p.shares)),
                            pending: Some(PendingOpening {
                                recipient_pk: p.recipient_pk,
                                refund_pk: p.refund_pk,
                                rho: p.rho,
                            }),
                            deposit_hint: None,
                        },
                        Kind::Refundable,
                        "link",
                    ),
                };
                out.insert(
                    k.index,
                    Owned {
                        cm: k.opening.commitment(),
                        nf: Spend::from_file(&file, k.index, &view.leaves)
                            .map(|s| s.nullifier(&self.scope))?,
                        file,
                        id,
                        shares: k.opening.shares(),
                        index: k.index,
                        spent: k.spent,
                        kind,
                        source,
                    },
                );
            }
        }
        let mut stored: Vec<(&NoteRecord, &'static str)> =
            self.state.notes.iter().map(|n| (n, "stored")).collect();
        let sent: Vec<NoteRecord> = self
            .state
            .sent
            .iter()
            .filter_map(|s| {
                s.pending.map(|p| NoteRecord {
                    position: s.position,
                    shares: s.shares.clone(),
                    cm: s.cm,
                    blind: None,
                    sk: None,
                    pending: Some(p),
                    source: "sent".into(),
                })
            })
            .collect();
        stored.extend(sent.iter().map(|n| (n, "sent")));
        for (r, origin) in stored {
            let id = U256::from_be_bytes(r.position.0);
            let Ok(listed) = view.listed(id) else {
                continue;
            };
            let shares: u128 = r.shares.parse().context("stored shares")?;
            let file = record_file(&self.keys, r, listed.position, shares)?;
            let cm = file.cm().expect("a note");
            if b256(&cm) != r.cm {
                bail!("a stored note does not match its commitment {}", r.cm);
            }
            let kind = match (&file.pending, origin) {
                (None, _) => Kind::Note,
                (Some(_), "sent") => Kind::Refundable,
                (Some(p), _) if p.recipient_pk == pk(&file.sk) => Kind::Claimable,
                (Some(_), _) => Kind::Refundable,
            };
            // One record opens every leaf of its commitment; none yet means not on chain yet.
            for index in view.indices_of(&cm) {
                if out.contains_key(&index) {
                    continue;
                }
                let nf = Spend::from_file(&file, index, &view.leaves)?.nullifier(&self.scope);
                out.insert(
                    index,
                    Owned {
                        spent: view.spent.contains(&nf),
                        file: file.clone(),
                        id,
                        shares,
                        index,
                        cm,
                        nf,
                        kind,
                        source: source_name(&r.source),
                    },
                );
            }
        }
        Ok(out.into_values().collect())
    }

    /// Nullifiers of notes an open intent or a live RFQ leg holds.
    pub fn order_holds(&self, view: &View) -> HashSet<Digest> {
        let now = view.head_time();
        let mut out = HashSet::new();
        for i in &self.state.intents {
            if i.cancelled.is_none() && i.expires_at >= now {
                out.extend(i.nullifiers.iter().filter_map(|n| digest(*n).ok()));
            }
        }
        for l in &self.state.legs {
            if l.deadline >= now {
                out.extend(l.nullifiers.iter().filter_map(|n| digest(*n).ok()));
            }
        }
        out
    }

    pub fn reserved(&self, view: &View) -> HashSet<Digest> {
        let mut out = self.order_holds(view);
        out.extend(pending_holds(&self.state.in_flight, view.head_time()));
        out
    }

    /// Unspent, unreserved ordinary notes of `id`, largest first.
    pub fn spendable(&self, view: &View, id: U256) -> Result<Vec<Owned>> {
        let reserved = self.reserved(view);
        let sk = self.keys.sk();
        let mut notes: Vec<Owned> = self
            .notes(view)?
            .into_iter()
            .filter(|n| {
                n.id == id
                    && n.kind == Kind::Note
                    && !n.spent
                    && n.shares > 0
                    && n.file.sk == sk
                    && !reserved.contains(&n.nf)
            })
            .collect();
        notes.sort_by(|a, b| b.shares.cmp(&a.shares).then(a.index.cmp(&b.index)));
        Ok(notes)
    }

    /// One or two notes of `id` holding at least `shares`: the smallest note that does, else the
    /// two largest. `None` when the notes hold enough only together (consolidate first).
    pub fn pick(&self, view: &View, id: U256, shares: u128) -> Result<Option<Vec<Owned>>> {
        let notes = self.spendable(view, id)?;
        let total: u128 = notes.iter().map(|n| n.shares).sum();
        ensure!(
            total >= shares,
            "position {} holds {total} spendable shares, fewer than {shares}",
            position_hex(id)
        );
        if let Some(one) = notes.iter().rev().find(|n| n.shares >= shares) {
            return Ok(Some(vec![one.clone()]));
        }
        if notes.len() >= 2 && notes[0].shares + notes[1].shares >= shares {
            return Ok(Some(notes[..2].to_vec()));
        }
        Ok(None)
    }

    /// A reviewed outcome must consume exactly its recovered credit. Do not
    /// silently choose a later deposit or merge independent holds.
    pub fn pick_for_action(
        &self,
        view: &View,
        id: U256,
        shares: u128,
        from: Option<NoteRef>,
    ) -> Result<Option<Vec<Owned>>> {
        let Some(note) = from else {
            return self.pick(view, id, shares);
        };
        let selected = self.spendable(view,id)?.into_iter()
            .find(|n| n.index == note.index && b256(&n.cm) == note.commitment && n.shares == shares)
            .context("the reviewed note is unavailable or the position or full share count changed. Check the credit again")?;
        Ok(Some(vec![selected]))
    }

    /// Reopen only the one or two leaves of a reviewed private quote.
    /// Rounding down can leave change in the seller's account.
    pub fn quote_inputs(
        &self,
        view: &View,
        id: U256,
        shares: u128,
        selected: &[NoteRef],
    ) -> Result<Vec<Owned>> {
        ensure!((1..=2).contains(&selected.len()), "select one or two notes");
        let mut free = self.spendable(view, id)?;
        let mut inputs = Vec::new();
        for note in selected {
            let index = free
                .iter()
                .position(|n| NoteRef::from(n) == *note)
                .context("the reviewed trade input is no longer available")?;
            inputs.push(free.swap_remove(index));
        }
        let total: U256 = inputs.iter().map(|n| U256::from(n.shares)).sum();
        ensure!(
            shares > 0 && total >= U256::from(shares),
            "the selected notes cannot fund this trade"
        );
        Ok(inputs)
    }

    /// The notes named by their commitments. Two deposits of one amount through one deposit
    /// address insert one commitment at two leaves: separate notes, told apart by leaf index, so
    /// each name takes a copy not yet taken.
    pub fn named(&self, view: &View, id: U256, commitments: &[Digest]) -> Result<Vec<Owned>> {
        let notes = self.spendable(view, id)?;
        let mut taken = Vec::new();
        commitments
            .iter()
            .map(|c| {
                let n = notes
                    .iter()
                    .find(|n| n.cm == *c && !taken.contains(&n.index))
                    .cloned()
                    .with_context(|| format!("note {} is not spendable", dec(c)))?;
                taken.push(n.index);
                Ok(n)
            })
            .collect()
    }

    /// The account's own note or claimable/refundable payment of commitment `cm`. One commitment
    /// can sit at several leaves, each its own note: the first unspent and unreserved one, else
    /// the first unspent, else the first.
    pub fn held(&self, view: &View, cm: &Digest) -> Result<Owned> {
        let reserved = self.reserved(view);
        self.notes(view)?
            .into_iter()
            .filter(|n| n.cm == *cm)
            .min_by_key(|n| (n.spent, reserved.contains(&n.nf)))
            .with_context(|| format!("this account holds no note {}", dec(cm)))
    }

    /// A view whose latest committed root covers `leaves` leaves: commits the current root
    /// first when none does.
    pub async fn committed(&mut self, view: View, leaves: u32) -> Result<(View, u32)> {
        if let Some((_, n)) = view.committed_root(leaves)? {
            return Ok((view, n));
        }
        self.send(
            self.chain.pool,
            SealPool::commitRootCall {}.abi_encode(),
            U256::ZERO,
        )
        .await?;
        let view = self.sync().await?;
        let (_, n) = view
            .committed_root(leaves)?
            .context("the pool committed no root over the notes")?;
        Ok((view, n))
    }

    /// The context of an action of this pool, valid for an hour from the latest block.
    pub fn ctx(&self, view: &View) -> TransactCtx {
        TransactCtx {
            chain_id: self.chain.chain_id(),
            pool: self.pool_bytes(),
            recipient: [0; 20],
            relayer: [0; 20],
            fee: 0,
            action_hash: [0; 32],
            memo_hash: [0; 32],
            hint: [0; 32],
            expiry: view.head_time() + EXPIRY_SECONDS,
        }
    }

    /// The request spending `inputs` against the committed root over `leaves` leaves.
    #[allow(clippy::too_many_arguments)]
    pub fn request(
        &self,
        view: &View,
        leaves: u32,
        inputs: &[Owned],
        ctx: TransactCtx,
        to: Option<(Digest, u128)>,
        payment: Option<(DerivedPayment, u128)>,
        public_out: u128,
        refund: bool,
        op: Option<Op>,
        memo: Option<Vec<u8>>,
    ) -> Result<TransactRequest> {
        let mut ctx = ctx;
        if let Some(m) = &memo {
            ctx.memo_hash = memo::memo_hash(m);
        }
        let words = match self.keys.account() {
            Some(account) => Some(FromWords {
                account: *account,
                payment,
                op,
                received: 0,
            }),
            None => {
                ensure!(
                    payment.is_none(),
                    "a raw-key account pays only to precommitments"
                );
                None
            }
        };
        Ok(TransactRequest {
            inputs: inputs.iter().map(|n| n.file.clone()).collect(),
            indices: inputs.iter().map(|n| n.index).collect(),
            membership: Membership::Leaves(tree_of(&view.leaves[..leaves as usize])),
            to,
            fee_to: None,
            refund,
            public_out,
            ctx,
            memo,
            words,
        })
    }

    /// Proves `req` natively and checks it with the pool's verifier before anything is sent.
    pub fn prove(&self, req: &TransactRequest) -> Result<Timed<Transacted>> {
        let start = Instant::now();
        let t = transact(&P100T, &P100T.config(), req, &mut rng())?;
        let seconds = start.elapsed().as_secs_f64();
        verify_transact(&t.proved.proof, &pv_u32(&t.proved.pv))
            .map_err(|e| anyhow!("the proof does not verify: {e:?}"))?;
        Ok(Timed { value: t, seconds })
    }

    pub fn prove_consolidation(&self, req: &ConsolidateRequest) -> Result<Timed<Consolidated>> {
        let start = Instant::now();
        let c = consolidate(&P100T, &P100T.config(), req, &mut rng())?;
        let seconds = start.elapsed().as_secs_f64();
        verify_consolidate(&c.proved.proof, &pv_u32(&c.proved.pv))
            .map_err(|e| anyhow!("the consolidation proof does not verify: {e:?}"))?;
        Ok(Timed { value: c, seconds })
    }

    /// Signs and sends a call, waiting for its receipt.
    pub async fn send(&self, to: Address, data: Vec<u8>, value: U256) -> Result<B256> {
        self.chain
            .rpc
            .send_data(
                &self.signer,
                self.chain.chain_id(),
                TxKind::Call(to),
                Bytes::from(data),
                value,
            )
            .await
    }

    /// Signs a call without sending it (`Rpc::sign`), so that what it makes can be saved first.
    pub async fn sign(&self, to: Address, data: Vec<u8>, value: U256) -> Result<Signed> {
        self.chain
            .rpc
            .sign(
                &self.signer,
                self.chain.chain_id(),
                TxKind::Call(to),
                Bytes::from(data),
                value,
            )
            .await
    }

    /// Broadcasts a signed transaction and waits for its receipt.
    pub async fn land(&self, signed: &Signed) -> Result<Value> {
        self.chain.rpc.broadcast(signed).await?;
        self.chain.rpc.receipt(signed.hash).await
    }

    /// Submits a direct transact to the pool; a raw-key account records its change.
    pub async fn submit(&mut self, t: &Transacted) -> Result<B256> {
        let (_, data) = pool_calldata(&t.proved, &t.ctx);
        // Saved first: stopped between the send and the save, the change could not be spent.
        self.after(t, "change")?;
        self.send(self.chain.pool, data, U256::ZERO).await
    }

    /// Records what the words do not rebuild of a proved transact: a raw-key account's change.
    pub fn after(&mut self, t: &Transacted, source: &str) -> Result<()> {
        if self.keys.account().is_none()
            && let Some((pos, shares)) = t.change.note
            && shares > 0
        {
            self.state.add_note(NoteRecord {
                position: B256::from(pos.word()),
                shares: shares.to_string(),
                cm: b256(&t.change.cm().expect("note")),
                blind: Some(elements(&t.change.owner.blind)),
                sk: None,
                pending: None,
                source: source.into(),
            });
            self.save()?;
        }
        Ok(())
    }

    /// Merges up to eight notes of one position into one note of the account.
    pub async fn consolidate(&mut self, view: View, notes: &[Owned]) -> Result<(View, Value)> {
        ensure!(
            (2..=8).contains(&notes.len()),
            "a consolidation merges two to eight notes"
        );
        let max = notes.iter().map(|n| n.index).max().expect("notes");
        let (view, leaves) = self.committed(view, max + 1).await?;
        let req = ConsolidateRequest {
            inputs: notes.iter().map(|n| n.file.clone()).collect(),
            indices: notes.iter().map(|n| n.index).collect(),
            membership: Membership::Leaves(tree_of(&view.leaves[..leaves as usize])),
            ctx: self.ctx(&view),
            memo: None,
            words: self.keys.account().copied(),
        };
        let proved = self.prove_consolidation(&req)?;
        let c = &proved.value;
        let data = consolidate_calldata(&c.proved, &c.ctx);
        // Saved before the send, which can be cut short after its broadcast: nothing else holds the
        // merged note's blinding. A saved note that never reaches the chain is not counted.
        if self.keys.account().is_none() {
            let (pos, shares) = c.merged.note.expect("merged note");
            self.state.add_note(NoteRecord {
                position: B256::from(pos.word()),
                shares: shares.to_string(),
                cm: b256(&c.merged.cm().expect("note")),
                blind: Some(elements(&c.merged.owner.blind)),
                sk: None,
                pending: None,
                source: "consolidated".into(),
            });
            self.save()?;
        }
        let tx = self.send(self.chain.pool, data, U256::ZERO).await?;
        let view = self.sync().await?;
        let total: u128 = notes.iter().map(|n| n.shares).sum();
        Ok((
            view,
            json!({"txHash": tx, "notes": notes.len(), "shares": total.to_string(),
                "commitment": dec(&c.merged.cm().expect("note")),
                "proveSeconds": round(proved.seconds)}),
        ))
    }

    /// Notes of `id` holding `shares` in at most two: consolidates the largest notes first
    /// when needed.
    pub async fn inputs_for(
        &mut self,
        mut view: View,
        id: U256,
        shares: u128,
        steps: &mut Vec<Value>,
    ) -> Result<(View, Vec<Owned>)> {
        loop {
            if let Some(notes) = self.pick(&view, id, shares)? {
                return Ok((view, notes));
            }
            let notes = self.spendable(&view, id)?;
            let take = notes.len().min(8);
            let (next, step) = self.consolidate(view, &notes[..take]).await?;
            steps.push(step);
            view = next;
        }
    }
}

fn source_name(s: &str) -> &'static str {
    match s {
        "received" => "received",
        "direct" => "direct",
        "rfq" => "rfq",
        "link" => "link",
        "fee" => "fee",
        "consolidated" => "consolidated",
        _ => "change",
    }
}

pub fn round(seconds: f64) -> f64 {
    (seconds * 100.0).round() / 100.0
}

/// The id of a position as its 32-byte word.
pub fn position_word(pos: &Position) -> B256 {
    B256::from(id_of(pos).to_be_bytes::<32>())
}

/// The commitment at output `k` of a proof's public values.
pub fn output_cm(proved: &Proved, k: usize) -> Digest {
    let at = seal_client::transact::PV_CM_OUT + 8 * k;
    std::array::from_fn(|i| proved.pv[at + i])
}

/// The nullifier at input `k`.
pub fn input_nf(proved: &Proved, k: usize) -> Digest {
    let at = seal_client::transact::PV_NF + 8 * k;
    std::array::from_fn(|i| proved.pv[at + i])
}
