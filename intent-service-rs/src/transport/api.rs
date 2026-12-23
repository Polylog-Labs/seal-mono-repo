use super::super::{
    config::Config,
    crypto,
    domain::{
        quote::{self, DEFAULT_INTENT_SECONDS},
        relay::{self, WireError},
        stark::FeeKey,
    },
    runtime::direct::{self, Direct},
    storage::delivery::Store,
};
use super::{
    admission, book,
    rpc::{Rpc, now},
    wire,
};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, MatchedPath, Path, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use lru::LruCache;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::num::NonZeroUsize;
use std::{
    collections::{BTreeMap, HashMap},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::Semaphore,
    time::{self, Instant},
};

/// Requests per minute the onion service answers, from all Tor clients together. Tor gives no
/// client address, so its users share this budget instead of each having a per-IP one. Writes
/// still need single-use admission work, and tor's own proof-of-work defence meters connections.
/// When the onion service exports circuits, each circuit is also held to a client's own limits.
const ONION_REQUESTS_PER_MINUTE: u32 = 3_000;
/// Requests per minute one client address, or one Tor circuit, may make to the private API,
/// besides its status polls.
const CLIENT_REQUESTS_PER_MINUTE: u32 = 180;
/// One client can burst up to a minute of valid writes, then earns one new write per second.
const CLIENT_WRITES_PER_MINUTE: u32 = 60;
/// Admission weights for requests that can use the background RPC queue.
/// A warm grid quote can be local. A swap quote prices several routes. These
/// are relative costs, not a claim about a fixed number of upstream calls.
#[derive(Clone, Copy)]
pub(crate) enum RpcRoute {
    Grid { batch: bool },
    Register,
    DepositQuote,
    Deposit,
    MarginQuote,
    Margin,
    Publish,
    Cancel,
    SwapQuote,
}

impl RpcRoute {
    fn credits(self) -> u32 {
        match self {
            Self::Grid { .. } => 1,
            Self::Register => 2,
            Self::Cancel => 3,
            Self::DepositQuote | Self::Deposit | Self::Publish => 4,
            Self::SwapQuote | Self::MarginQuote | Self::Margin => 6,
        }
    }

    fn scope(self) -> Option<(&'static str, Option<&'static [u8]>)> {
        match self {
            Self::Grid { batch: true } => Some(("quote", Some(b"batch"))),
            Self::Grid { batch: false }
            | Self::SwapQuote
            | Self::DepositQuote
            | Self::MarginQuote => Some(("quote", None)),
            Self::Register => Some(("deposit-address", None)),
            Self::Deposit => Some(("deposit", None)),
            Self::Margin => Some(("margin", None)),
            Self::Publish | Self::Cancel => None,
        }
    }
}

/// Status polls (`GET /relay/status/{id}`) per minute one client may make, apart from its other
/// requests: a wallet polls each action every 2 seconds, and a client may follow a few at once.
const STATUS_POLLS_PER_MINUTE: u32 = 150;
/// Client identities whose request budgets are kept at once. A new client evicts the one seen
/// least recently, which has usually refilled its budget already.
const MAX_CLIENTS: usize = 32_768;
/// Client identities whose writes are tracked at once. Beyond it, a new client waits.
const MAX_WRITERS: usize = 16_384;
/// Where tor puts a connection's circuit when it exports circuits
/// (`HiddenServiceExportCircuitID haproxy`): the source address `fc00:dead:beef:4dad::/64`, with the
/// circuit's global identifier in its last 32 bits.
const TOR_CIRCUIT_PREFIX: [u16; 4] = [0xfc00, 0xdead, 0xbeef, 0x4dad];
/// Memos one client uploaded that no indexed event binds yet, at once (#379). Each waits about a
/// finalization for its event, and the store keeps at most 1,000 such uploads from everyone, so one
/// client cannot crowd out the others.
const CLIENT_UNCONFIRMED_MEMOS: usize = 32;
/// The same for every onion client together, when they share one identity.
const ONION_UNCONFIRMED_MEMOS: usize = 256;
const BOOK_READS_PER_MINUTE: u32 = 300;
const BOOK_ABUSE_PER_MINUTE: u32 = 600;
const BOOK_TIMEOUT_SECONDS: u64 = 3600;

const CLIENT_HISTORY: NonZeroUsize = NonZeroUsize::new(8192).unwrap();

#[derive(Default)]
struct BookReader {
    minute: u64,
    requests: u32,
}

struct BookReadLimit {
    readers: LruCache<Vec<u8>, BookReader>,
    blocked: LruCache<Vec<u8>, u64>,
}

impl Default for BookReadLimit {
    fn default() -> Self {
        Self {
            readers: LruCache::new(CLIENT_HISTORY),
            blocked: LruCache::new(CLIENT_HISTORY),
        }
    }
}

impl BookReadLimit {
    fn retry_after(&mut self, identity: Vec<u8>, timestamp: u64) -> Option<u64> {
        if let Some(until) = self.blocked.peek(&identity)
            && *until > timestamp
        {
            return Some(*until - timestamp);
        }
        let minute = timestamp / 60;
        let reader = self
            .readers
            .get_or_insert_mut(identity.clone(), BookReader::default);
        if reader.minute != minute {
            *reader = BookReader {
                minute,
                requests: 0,
            };
        }
        reader.requests += 1;
        if reader.requests > BOOK_ABUSE_PER_MINUTE {
            self.blocked.put(identity, timestamp + BOOK_TIMEOUT_SECONDS);
            Some(BOOK_TIMEOUT_SECONDS)
        } else {
            (reader.requests > BOOK_READS_PER_MINUTE).then_some(60 - timestamp % 60)
        }
    }
}

/// Two rotating Bloom filters for the two valid admission epochs. A false
/// positive asks for new work. A live stamp is never evicted to admit another.
#[derive(Default)]
struct Stamps {
    epochs: [StampEpoch; 2],
}

#[derive(Default)]
struct StampEpoch {
    expiry: u64,
    bits: Vec<u64>,
}

impl Stamps {
    // Eight MiB per active epoch. The work digest supplies eight independent slices.
    const WORDS: usize = 1 << 20;

    fn bits(stamp: &[u8; 32]) -> impl Iterator<Item = (usize, u64)> + '_ {
        stamp.chunks_exact(4).map(|part| {
            let index = u32::from_be_bytes(part.try_into().expect("four bytes")) as usize;
            ((index >> 6) % Self::WORDS, 1u64 << (index & 63))
        })
    }

    fn spent(&self, stamp: &[u8; 32], time: u64) -> bool {
        self.epochs.iter().any(|epoch| {
            epoch.expiry > time
                && Self::bits(stamp).all(|(word, mask)| epoch.bits[word] & mask != 0)
        })
    }

    fn spend(&mut self, stamp: [u8; 32], expiry: u64, time: u64) -> bool {
        if time >= expiry || self.spent(&stamp, time) {
            return false;
        }
        let epoch = &mut self.epochs[((expiry / 300) % 2) as usize];
        if epoch.expiry != expiry {
            if epoch.expiry > time {
                return false;
            }
            epoch.expiry = expiry;
            epoch.bits = vec![0; Self::WORDS];
        }
        for (word, mask) in Self::bits(&stamp) {
            epoch.bits[word] |= mask;
        }
        true
    }
}

/// Proof of admission work: the digest of the `x-seal-work` header, and when its epoch ends.
#[derive(Clone, Copy)]
pub(crate) struct Work {
    pub(crate) digest: [u8; 32],
    pub(crate) expiry: u64,
}

/// Writes admitted in the current and the previous minute: the load that sets how much work a
/// write costs. Only admitted writes count, so raising the cost for others costs work too.
#[derive(Default)]
struct WorkLoad {
    minute: u64,
    current: u32,
    previous: u32,
}

impl WorkLoad {
    fn roll(&mut self, time: u64) {
        let minute = time / 60;
        if minute != self.minute {
            self.previous = if minute == self.minute + 1 {
                self.current
            } else {
                0
            };
            self.current = 0;
            self.minute = minute;
        }
    }
    fn record(&mut self, time: u64) {
        self.roll(time);
        self.current = self.current.saturating_add(1);
    }
    /// The busier of this minute and the last, so the cost falls within two idle minutes.
    fn rate(&mut self, time: u64) -> u32 {
        self.roll(time);
        self.current.max(self.previous)
    }
}

/// Work asked for at `rate` admitted writes a minute: `base`, plus one bit for each doubling of the
/// rate beyond `threshold`, at most `max`. A `threshold` of 0 keeps `base`.
fn work_difficulty(base: u8, max: u8, threshold: u32, rate: u32) -> u8 {
    if threshold == 0 || rate <= threshold {
        return base;
    }
    let extra = (rate / threshold).ilog2() + 1;
    base.saturating_add(u8::try_from(extra).unwrap_or(u8::MAX))
        .min(max)
}

/// Writes in progress, per client identity. A client holds one slot per write until its answer,
/// so one client cannot occupy every write the service runs at once.
#[derive(Clone, Default)]
pub(crate) struct WriteSlots(Arc<Mutex<HashMap<Vec<u8>, u32>>>);

impl WriteSlots {
    fn take(&self, identity: &[u8], limit: u32) -> Option<WriteSlot> {
        let mut writers = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !writers.contains_key(identity) && writers.len() >= MAX_WRITERS {
            return None;
        }
        let count = writers.entry(identity.to_vec()).or_insert(0);
        if *count >= limit {
            return None;
        }
        *count += 1;
        Some(WriteSlot {
            slots: self.clone(),
            identity: identity.to_vec(),
        })
    }
    #[cfg(test)]
    fn in_progress(&self, identity: &[u8]) -> u32 {
        self.0.lock().unwrap().get(identity).copied().unwrap_or(0)
    }
}

/// One write in progress. Dropping it frees the slot.
pub(crate) struct WriteSlot {
    slots: WriteSlots,
    identity: Vec<u8>,
}

impl Drop for WriteSlot {
    fn drop(&mut self) {
        let mut writers = self
            .slots
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = writers.get_mut(&self.identity) {
            *count -= 1;
            if *count == 0 {
                writers.remove(&self.identity);
            }
        }
    }
}

pub struct Api {
    /// Configured neighbors that advertised their own origin on a recent valid book page.
    pub intent_neighbors: Mutex<std::collections::BTreeMap<String, std::time::Instant>>,
    pub config: Config,
    pub rpc: Rpc,
    pub db: deadpool_postgres::Pool,
    pub dispenser: Option<Arc<crate::dispenser::Dispenser>>,
    pub quote_key: [u8; 32],
    pub admission_key: [u8; 32],
    /// Admission challenges may outlive a restart. Client budgets and their key never do.
    client_key: [u8; 32],
    pub(super) registrations: super::deposit_addresses::RegistrationQuota,
    clients: Mutex<RateLimit>,
    prefixes: Mutex<LruCache<Vec<u8>, Bucket>>,
    book_reads: Mutex<BookReadLimit>,
    /// The onion budget's minute and its count so far.
    onion: Mutex<(u64, u32)>,
    stamps: Mutex<Stamps>,
    /// Admitted writes, which set the admission work.
    load: Mutex<WorkLoad>,
    slots: Semaphore,
    /// Backup reads, which may wait for peers, hold these and not `slots`.
    backup_reads: Semaphore,
    writers: WriteSlots,
    /// The fee key's public half and blinding seed: each private-fee quote names a fresh
    /// precommitment of it. Without it the relayer quotes nothing.
    pub fee_key: Option<FeeKey>,
    pub direct: Option<Arc<Direct>>,
    pub delivery: Option<Store>,
    pub backup: Option<super::backup::Backups>,
    /// The pool's finalized logs, which apps may start their history from.
    pub history: super::history::History,
    pub health: super::health::Health,
    pub checks: super::checks::Checks,
    /// The maker this relayer hosts, once it runs: it answers `/relay/rfq/*`.
    pub rfq: std::sync::OnceLock<Arc<crate::runtime::maker::Hosted>>,
    /// The executor's certificate for the quote signer (`quote::signing`), which `run` signs with
    /// the executor key. Simulation has no executor key, and so no certificate.
    pub quote_certificate: Option<String>,
    /// The batch route, where this deployment settles batches (`crate::batch`).
    pub batch: Option<Arc<crate::batch::Route>>,
    /// The fees quotes are issued from, kept hot by `fee_grid::run` in the service.
    pub fee_grid: Arc<crate::domain::fee_grid::FeeGrid>,
}
impl Api {
    pub fn new(
        config: Config,
        rpc: Rpc,
        db: deadpool_postgres::Pool,
        quote_key: [u8; 32],
        admission_key: [u8; 32],
    ) -> Self {
        let config_slots = (
            config.limits.request_slots as usize,
            config.limits.backup_read_slots as usize,
        );
        Self {
            history: super::history::History::new(config.pool, config.deployment_block),
            intent_neighbors: Default::default(),
            config,
            rpc,
            db,
            dispenser: None,
            quote_key,
            admission_key,
            client_key: crypto::random_key(),
            registrations: Default::default(),
            clients: Mutex::new(RateLimit::new(MAX_CLIENTS)),
            prefixes: Mutex::new(LruCache::new(CLIENT_HISTORY)),
            book_reads: Mutex::new(BookReadLimit::default()),
            onion: Mutex::new((0, 0)),
            stamps: Mutex::new(Stamps::default()),
            load: Mutex::new(WorkLoad::default()),
            slots: Semaphore::new(config_slots.0),
            backup_reads: Semaphore::new(config_slots.1),
            writers: WriteSlots::default(),
            fee_key: None,
            direct: None,
            delivery: None,
            backup: None,
            health: Default::default(),
            checks: Default::default(),
            rfq: Default::default(),
            quote_certificate: None,
            batch: None,
            fee_grid: Default::default(),
        }
    }
    /// `/relay/info`'s `quoteSigner`: the address that signs quotes and acceptance receipts,
    /// and the executor's certificate for it.
    pub(crate) fn quote_signer(&self) -> Value {
        let address = quote::signing::signer(&self.quote_key)
            .ok()
            .map(|signer| signer.address());
        json!({"address":address,"certificate":self.quote_certificate,"scheme":"eip712"})
    }
    /// The work a write costs now: `workDifficulty`, raised under load.
    pub(crate) fn difficulty(&self) -> u8 {
        let base = self.config.work_difficulty;
        let limits = &self.config.limits;
        let rate = self.load.lock().expect("load mutex").rate(now());
        work_difficulty(
            base,
            limits.max_work_difficulty(base),
            limits.work_load_per_minute,
            rate,
        )
    }
    pub(crate) fn challenge(&self) -> Value {
        let epoch = now() / 300;
        let token = format!(
            "{epoch}.{}",
            crypto::mac(&self.admission_key, epoch.to_string().as_bytes())
        );
        json!({"admission":{"token":token,"difficulty":self.difficulty(),"expiresAt":(epoch+2)*300}})
    }
    /// The 428 answer that hands out a fresh challenge. A missing, invalid, expired or spent stamp
    /// all get it.
    pub(crate) fn work_required(&self) -> Response {
        super::metrics::METRICS.admission("work_required");
        (StatusCode::PRECONDITION_REQUIRED, Json(self.challenge())).into_response()
    }
    /// Checks the `x-seal-work` header against this path and body. Does not spend it.
    pub(crate) fn admitted(&self, headers: &HeaderMap, path: &str, body: &[u8]) -> Option<Work> {
        let work = headers.get("x-seal-work").and_then(|v| v.to_str().ok())?;
        let (token, nonce) = work.rsplit_once(':')?;
        let (epoch, mac) = token.split_once('.')?;
        let Ok(epoch) = epoch.parse::<u64>() else {
            return None;
        };
        if !(now() / 300).saturating_sub(1).le(&epoch)
            || epoch > now() / 300
            || nonce.len() != 24
            || !nonce.bytes().all(|b| b.is_ascii_hexdigit())
            || crypto::verify_mac(&self.admission_key, epoch.to_string().as_bytes(), mac).is_err()
        {
            return None;
        }
        let mut hash = Sha256::new();
        hash.update(format!("seal.admission:{token}:{path}:"));
        hash.update(Sha256::digest(body));
        hash.update(format!(":{nonce}"));
        let digest = hash.finalize();
        let zeros = digest.iter().take_while(|b| **b == 0).count() * 8;
        let zeros = zeros
            + digest
                .get(zeros / 8)
                .map_or(0, |b| b.leading_zeros() as usize);
        // Work done before the load rose is short now, and is asked again at the current cost.
        if zeros < self.difficulty() as usize {
            return None;
        }
        let work = Work {
            digest: Sha256::digest(work.as_bytes()).into(),
            expiry: (epoch + 2) * 300,
        };
        (!self
            .stamps
            .lock()
            .expect("stamp mutex")
            .spent(&work.digest, now()))
        .then_some(work)
    }
    /// Counts an admitted write whose work was spent elsewhere, so it raises the cost of the next.
    pub(crate) fn record_load(&self) {
        self.load.lock().expect("load mutex").record(now());
    }
    /// Spends checked work. False when another request spent it first.
    pub(crate) fn spend(&self, work: Work) -> bool {
        let spent = self
            .stamps
            .lock()
            .expect("stamp mutex")
            .spend(work.digest, work.expiry, now());
        if spent {
            self.record_load();
        }
        spent
    }
    /// Commit local admission after cheap validation and before proof verification, RPC or storage.
    pub(crate) fn admit_write(
        &self,
        client: &Client,
        work: Work,
        scope: Option<(&'static str, Option<&[u8]>)>,
    ) -> Option<Response> {
        self.charge_write(client, scope, 0, || self.spend(work))
    }

    /// Keep the public RPC reservation, write token, cooldown and single-use
    /// stamp atomic. Local writes and signer work need no public RPC credits.
    pub(crate) fn admit_rpc(
        &self,
        client: &Client,
        work: Work,
        route: RpcRoute,
    ) -> Option<Response> {
        self.charge_write(client, route.scope(), route.credits(), || self.spend(work))
    }

    /// The backup database commits the stamp and copy together. Reserve capacity for that
    /// attempt before starting its transaction, including when the database later refuses it.
    pub(crate) fn admit_backup_attempt(&self, client: &Client) -> Option<Response> {
        self.charge_write(client, None, 0, || true)
    }

    fn charge_write(
        &self,
        client: &Client,
        scope: Option<(&'static str, Option<&[u8]>)>,
        credits: u32,
        spend: impl FnOnce() -> bool,
    ) -> Option<Response> {
        let at = Instant::now();
        let mut clients = self.clients.lock().expect("rate mutex");
        let budget = clients.entry(&client.identity, at);
        let key = scope.filter(|_| !client.onion).map(|(kind, subject)| {
            (
                kind,
                subject.map(|bytes| <[u8; 32]>::from(Sha256::digest(bytes))),
            )
        });
        if let Some(key) = &key
            && let Some(until) = budget.cooldowns.get(key)
            && *until > at
        {
            let remaining = (*until - at).as_secs_f64().ceil() as u64;
            return Some(cooldown(remaining));
        }
        let rate = if client.onion {
            ONION_REQUESTS_PER_MINUTE
        } else {
            CLIENT_WRITES_PER_MINUTE
        };
        let mut bucket = budget.writes.unwrap_or_else(|| Bucket::full(rate, at));
        if let Err(seconds) = bucket.take(rate, at) {
            return Some(retry_response(
                seconds,
                "Write limit reached. Retry shortly.",
            ));
        }
        // Two credits per allowed write, continuously refilled. Keep the
        // shared Tor budget proportional to its larger request allowance.
        let mut rpc = budget.rpc;
        if credits > 0 {
            let limit = 2 * rate;
            let available = rpc.get_or_insert_with(|| Bucket::full(limit, at));
            if let Err(seconds) = available.charge(limit, credits, at) {
                return Some(retry_response(seconds, "RPC limit reached. Retry shortly."));
            }
        }
        if !spend() {
            return Some(self.work_required());
        }
        budget.writes = Some(bucket);
        budget.rpc = rpc;
        if let Some(key) = key {
            budget.cooldowns.retain(|_, until| *until > at);
            budget
                .cooldowns
                .insert(key, at + Duration::from_secs(cooldown_seconds(key.0)));
        }
        None
    }

    /// Counts `client`'s upload of `hash`, a memo no indexed event binds yet, until `expires`.
    /// Those an event binds by now (`bound`) or past their time no longer count. Refused while
    /// the client has as many as it may, so one client's junk cannot take the store's room for
    /// unconfirmed memos from the others.
    pub(crate) fn hold_memo(
        &self,
        client: &Client,
        hash: alloy::primitives::B256,
        expires: u64,
        now: u64,
        bound: impl Fn(&alloy::primitives::B256) -> bool,
    ) -> Option<Response> {
        let limit = if client.onion {
            ONION_UNCONFIRMED_MEMOS
        } else {
            CLIENT_UNCONFIRMED_MEMOS
        };
        let mut clients = self.clients.lock().expect("rate mutex");
        let memos = &mut clients.entry(&client.identity, Instant::now()).memos;
        memos.retain(|(held, until)| *until > now && !bound(held));
        if memos.iter().any(|(held, _)| *held == hash) {
            return None;
        }
        if memos.len() >= limit {
            let first = memos.iter().map(|(_, until)| *until).min().unwrap_or(now);
            return Some(retry_response(
                first.saturating_sub(now).max(1),
                "Too many unconfirmed memos from this client. Retry once their payments are confirmed, or send the payment file.",
            ));
        }
        memos.push((hash, expires));
        None
    }

    /// Stops counting an upload that was not stored, or that an event already backs.
    pub(crate) fn release_memo(&self, client: &Client, hash: &alloy::primitives::B256) {
        let mut clients = self.clients.lock().expect("rate mutex");
        if let Some(budgets) = clients.clients.peek_mut(&client.identity) {
            budgets.memos.retain(|(held, _)| held != hash);
        }
    }
}
pub(crate) fn fail(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"error":message}))).into_response()
}

/// Reads of the public intent book. They are open to any origin and rate limited apart from the
/// private endpoints.
/// Liveness and balances of this relayer, readable from any origin: nothing in them is private.
fn status_path(path: &str) -> bool {
    path == "/relay/health"
        || path == "/relay/checks"
        || path == "/memos/feed"
        || path == "/history/logs"
        || (path.starts_with("/memos/0x") && path.len() == "/memos/0x".len() + 64)
}

/// Reads anyone may make from any origin: the public intent book and the relayer's status.
fn public_read_request(request: &Request) -> bool {
    let path = request.uri().path();
    if !(path == "/relay/intents"
        || path.starts_with("/relay/intents/")
        || status_path(path)
        || path == "/relay/rfq/makers")
    {
        return false;
    }
    match *request.method() {
        Method::GET | Method::HEAD => true,
        // Mixed-method routes use private preflights for POST and PUT.
        Method::OPTIONS => request
            .headers()
            .get(header::ACCESS_CONTROL_REQUEST_METHOD)
            .is_none_or(|method| method != "POST" && method != "PUT"),
        _ => false,
    }
}

/// Marks a request that arrived through this relayer's onion service.
#[derive(Clone, Copy)]
pub struct Onion;

/// Who a request is from, as far as limits go: a keyed hash of the client's address or Tor
/// circuit, or the one identity every onion request shares.
#[derive(Clone)]
pub(crate) struct Client {
    pub(crate) identity: Vec<u8>,
    pub(crate) prefixes: Vec<(Vec<u8>, u32)>,
    /// True when the client shares the one onion identity: it came through the onion service and
    /// that service exports no circuits. Such clients are bounded together, never one by one.
    pub(crate) onion: bool,
}

/// The Tor circuit a connection came over, when the onion service exports circuits.
pub(crate) fn tor_circuit(peer: SocketAddr) -> Option<u32> {
    let IpAddr::V6(ip) = peer.ip() else {
        return None;
    };
    let segments = ip.segments();
    (segments[..4] == TOR_CIRCUIT_PREFIX && segments[4] == 0 && segments[5] == 0)
        .then(|| (u32::from(segments[6]) << 16) | u32::from(segments[7]))
}

/// The largest body a path accepts: what its handler's own limit allows.
fn body_limit(path: &str) -> usize {
    if path.starts_with("/memos/") {
        super::memos::MAX_BODY
    } else if super::backup::BASES
        .iter()
        .any(|base| path.starts_with(&format!("{base}/")))
    {
        // An account backup, under every path the backup routes are served at.
        crate::storage::backup::MAX_BODY
    } else {
        wire::MAX_BODY
    }
}

/// Reads the whole body within `seconds`, so a client that trickles one holds only its own write
/// slot, never one of the service's shared ones.
async fn buffered(request: Request, seconds: u64) -> Result<Request, Response> {
    let limit = body_limit(request.uri().path());
    let declared = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|length| length.to_str().ok())
        .and_then(|length| length.parse::<usize>().ok());
    if declared.is_some_and(|length| length > limit) {
        return Err(fail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Request body too large",
        ));
    }
    let (parts, body) = request.into_parts();
    match time::timeout(
        Duration::from_secs(seconds),
        axum::body::to_bytes(body, limit),
    )
    .await
    {
        Ok(Ok(bytes)) => Ok(Request::from_parts(parts, axum::body::Body::from(bytes))),
        Ok(Err(_)) => Err(fail(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Request body too large or incomplete",
        )),
        Err(_) => Err(fail(StatusCode::REQUEST_TIMEOUT, "Request body too slow")),
    }
}

/// Counts one onion request against the shared per-minute budget. Returns the seconds until the
/// next minute when it is spent.
fn onion_retry_after(budget: &mut (u64, u32), time: u64) -> Option<u64> {
    if budget.0 != time / 60 {
        *budget = (time / 60, 0);
    }
    budget.1 = budget.1.saturating_add(1);
    (budget.1 > ONION_REQUESTS_PER_MINUTE).then_some(60 - time % 60)
}

/// The budget a request draws on.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Budget {
    General,
    Status,
}

impl Budget {
    fn of(request: &Request) -> Self {
        if request.method() == Method::GET && request.uri().path().starts_with("/relay/status/") {
            Self::Status
        } else {
            Self::General
        }
    }
    fn per_minute(self) -> u32 {
        match self {
            Self::General => CLIENT_REQUESTS_PER_MINUTE,
            Self::Status => STATUS_POLLS_PER_MINUTE,
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::General => "client",
            Self::Status => "status",
        }
    }
}

/// A token bucket holding up to a minute's budget, refilled continuously.
#[derive(Clone, Copy)]
struct Bucket {
    tokens: f64,
    at: Instant,
}

impl Bucket {
    fn full(per_minute: u32, at: Instant) -> Self {
        Self {
            tokens: f64::from(per_minute),
            at,
        }
    }
    /// Takes one token, or says in whole seconds when one is free.
    fn take(&mut self, per_minute: u32, at: Instant) -> Result<(), u64> {
        self.charge(per_minute, 1, at)
    }

    fn charge(&mut self, per_minute: u32, amount: u32, at: Instant) -> Result<(), u64> {
        let capacity = f64::from(per_minute);
        let cost = f64::from(amount);
        let rate = capacity / 60.0;
        let elapsed = at.saturating_duration_since(self.at).as_secs_f64();
        self.tokens = (self.tokens + elapsed * rate).min(capacity);
        self.at = self.at.max(at);
        if self.tokens >= cost {
            self.tokens -= cost;
            Ok(())
        } else {
            Err((((cost - self.tokens) / rate).ceil() as u64).max(1))
        }
    }
}

struct ClientBudgets {
    general: Bucket,
    status: Bucket,
    writes: Option<Bucket>,
    rpc: Option<Bucket>,
    cooldowns: BTreeMap<(&'static str, Option<[u8; 32]>), Instant>,
    /// The client's uploaded memos no indexed event bound yet, with when each expires.
    memos: Vec<(alloy::primitives::B256, u64)>,
}

/// Request, write and cooldown state share the same per-client eviction boundary.
struct RateLimit {
    clients: LruCache<Vec<u8>, ClientBudgets>,
}

impl RateLimit {
    fn new(capacity: usize) -> Self {
        Self {
            clients: LruCache::new(NonZeroUsize::new(capacity).expect("positive client capacity")),
        }
    }

    fn entry(&mut self, identity: &[u8], at: Instant) -> &mut ClientBudgets {
        self.clients
            .get_or_insert_mut_ref(identity, || ClientBudgets {
                general: Bucket::full(Budget::General.per_minute(), at),
                status: Bucket::full(Budget::Status.per_minute(), at),
                writes: None,
                rpc: None,
                cooldowns: BTreeMap::new(),
                memos: Vec::new(),
            })
    }

    fn take(&mut self, identity: &[u8], budget: Budget, at: Instant) -> Result<(), u64> {
        let client = self.entry(identity, at);
        let bucket = match budget {
            Budget::General => &mut client.general,
            Budget::Status => &mut client.status,
        };
        bucket.take(budget.per_minute(), at)
    }
}

/// Preview the shared budgets before allocating client history. Commit them only when
/// the client's own budget admits the request. No lock spans an await.
fn request_budget(
    api: &Api,
    client: &Client,
    onion: bool,
    book: bool,
    budget: Budget,
) -> Option<Response> {
    let at = Instant::now();
    let time = now();
    let mut onion_budget = onion.then(|| api.onion.lock().expect("onion mutex"));
    let mut next_onion = onion_budget.as_deref().copied();
    if let Some(minute) = &mut next_onion
        && let Some(seconds) = onion_retry_after(minute, time)
    {
        return Some(retry_response(
            seconds,
            "This relayer's onion service is busy. Retry shortly.",
        ));
    }
    let mut prefix_budgets =
        (!client.prefixes.is_empty()).then(|| api.prefixes.lock().expect("prefix budgets"));
    let mut charged = Vec::with_capacity(client.prefixes.len());
    if let Some(prefixes) = prefix_budgets.as_deref() {
        for (key, factor) in &client.prefixes {
            let limit = CLIENT_REQUESTS_PER_MINUTE * factor;
            let mut slot = prefixes
                .peek(key)
                .copied()
                .unwrap_or_else(|| Bucket::full(limit, at));
            if let Err(seconds) = slot.take(limit, at) {
                return Some(retry_response(seconds, "Try again later"));
            }
            charged.push((key, slot));
        }
    }
    if !client.onion {
        if book {
            if let Some(seconds) = api
                .book_reads
                .lock()
                .expect("book rate mutex")
                .retry_after(client.identity.clone(), time)
            {
                super::metrics::METRICS.rate_limited("book");
                return Some(retry_response(seconds, "Order book read limit exceeded."));
            }
        } else if let Err(seconds) =
            api.clients
                .lock()
                .expect("rate mutex")
                .take(&client.identity, budget, at)
        {
            super::metrics::METRICS.rate_limited(budget.label());
            return Some(retry_response(seconds, "Try again later"));
        }
    }
    if let Some(prefixes) = prefix_budgets.as_deref_mut() {
        for (key, slot) in charged {
            prefixes.put(key.clone(), slot);
        }
    }
    if let (Some(stored), Some(next)) = (onion_budget.as_deref_mut(), next_onion) {
        *stored = next;
    }
    None
}

fn onion_identity(api: &Api) -> Vec<u8> {
    hex::decode(crypto::mac(&api.client_key, b"seal.client:onion")).expect("HMAC hex")
}

fn circuit_identity(api: &Api, circuit: u32) -> Vec<u8> {
    hex::decode(crypto::mac(
        &api.client_key,
        format!("seal.client:onion-circuit:{circuit}").as_bytes(),
    ))
    .expect("HMAC hex")
}

/// Requests that take none of the service's slots: reads answered from memory, and feed reads,
/// which may wait for the next envelope. The per-client budgets bound them.
fn slot_free(request: &Request) -> bool {
    if request.method() != Method::GET {
        return false;
    }
    let path = request.uri().path();
    matches!(
        path,
        "/healthz" | "/relay/info" | "/relay/metrics" | "/history/logs" | "/memos/feed"
    ) || path.starts_with("/relay/status/")
}

/// The service's request slots, as `/relay/metrics` names them.
#[derive(Clone, Copy)]
pub(crate) enum SlotClass {
    Request,
    Backup,
}

impl SlotClass {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Request => "request",
            Self::Backup => "backup_read",
        }
    }
}

/// Seconds a client refused for capacity is asked to wait.
const CAPACITY_RETRY_SECONDS: u64 = 2;

/// The 503 for a request that found no free slot in time.
fn capacity() -> Response {
    let mut response = admission::AdmissionError::Capacity.into_response();
    response.headers_mut().insert(
        header::RETRY_AFTER,
        CAPACITY_RETRY_SECONDS.to_string().parse().unwrap(),
    );
    response
}

impl Api {
    /// Slots in use and the slots there are, per class.
    pub(crate) fn slots_in_use(&self) -> [(SlotClass, usize, usize); 2] {
        let limits = &self.config.limits;
        let used = |slots: &Semaphore, total: u32| {
            (total as usize).saturating_sub(slots.available_permits())
        };
        [
            (
                SlotClass::Request,
                used(&self.slots, limits.request_slots),
                limits.request_slots as usize,
            ),
            (
                SlotClass::Backup,
                used(&self.backup_reads, limits.backup_read_slots),
                limits.backup_read_slots as usize,
            ),
        ]
    }
}

async fn guard_inner(
    State(api): State<Arc<Api>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> Response {
    if request.headers().len() > 32
        || request
            .headers()
            .iter()
            .map(|(k, v)| k.as_str().len() + v.len())
            .sum::<usize>()
            > 8192
    {
        return fail(
            StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
            "Headers too large",
        );
    }
    if request.headers().contains_key(header::CONTENT_ENCODING) {
        return fail(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Compressed bodies are not accepted",
        );
    }
    if request.method() == Method::POST
        && request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_none_or(|h| h.split(';').next() != Some("application/json"))
    {
        return fail(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected application/json",
        );
    }
    // Any site may call the service: writes carry proofs, signatures and admission work, and the
    // service uses no cookies or other ambient credentials, so an origin list protects nothing.
    let public_book = public_read_request(&request);
    if request.method() == Method::OPTIONS {
        return StatusCode::NO_CONTENT.into_response();
    }
    let onion = request.extensions().get::<Onion>().is_some();
    let circuit = if onion { tor_circuit(peer) } else { None };
    // Onion clients share one identity unless the onion service names each one's circuit.
    let shared = onion && circuit.is_none();
    let (identity, prefixes) = match circuit {
        Some(circuit) => (circuit_identity(&api, circuit), Vec::new()),
        None if onion => (onion_identity(&api), Vec::new()),
        None => match client_keys(&api, peer, request.headers()) {
            Ok(keys) => keys,
            Err(_) => return fail(StatusCode::BAD_REQUEST, "Invalid client identity"),
        },
    };
    let client = Client {
        identity: identity.clone(),
        prefixes,
        onion: shared,
    };
    if let Some(response) = request_budget(&api, &client, onion, public_book, Budget::of(&request))
    {
        return response;
    }
    request.extensions_mut().insert(client);
    let (_write, _permit) = if public_book || slot_free(&request) {
        (None, None)
    } else {
        let mut write = None;
        if request.method() == Method::POST {
            if !shared {
                let limit = api.config.limits.write_slots_per_client;
                let Some(slot) = api.writers.take(&identity, limit) else {
                    super::metrics::METRICS.rate_limited("writes");
                    return retry_response(
                        2,
                        "This client already has as many requests in progress as it may.",
                    );
                };
                write = Some(slot);
            }
            request = match buffered(request, api.config.limits.body_read_seconds).await {
                Ok(request) => request,
                Err(response) => return response,
            };
        }
        // A read of a missing backup waits for peers, so it must not hold a slot that quotes and
        // submissions need.
        let (slots, class) = if request.method() == Method::GET && super::backup::is_path(&request)
        {
            (&api.backup_reads, SlotClass::Backup)
        } else {
            (&api.slots, SlotClass::Request)
        };
        // A burst queues briefly instead of being refused at once.
        let wait = Duration::from_millis(api.config.limits.slot_wait_millis);
        let Ok(Ok(permit)) = time::timeout(wait, slots.acquire()).await else {
            super::metrics::METRICS.capacity_refused(class.label());
            return capacity();
        };
        (write, Some(permit))
    };
    // The outer guard applies response policy to successes and early failures.
    // OPTIONS has already returned above, without consuming admission capacity.
    match time::timeout(Duration::from_secs(45), next.run(request)).await {
        Ok(response) => response,
        Err(_) => fail(StatusCode::GATEWAY_TIMEOUT, "execution_response_timeout"),
    }
}
/// A wire-contract refusal (`domain::relay::WireError`) as its answer.
pub(crate) fn refuse(error: WireError) -> Response {
    let status = match error {
        WireError::Invalid => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::BAD_REQUEST,
    };
    (
        status,
        Json(json!({"error":error.code(),"message":error.message()})),
    )
        .into_response()
}
/// Respond to a retired archive route.
async fn archive_gone() -> Response {
    let error = WireError::UnsupportedFormat;
    (
        StatusCode::GONE,
        Json(json!({"error":error.code(),"message":error.message()})),
    )
        .into_response()
}
/// Client-facing quote failure. Only static labels are logged; provider errors may contain
/// URLs or credentials, so their text never reaches the response.
pub(crate) fn quote_failure(error: &anyhow::Error) -> (&'static str, String) {
    let (reason, message) = match error.downcast_ref::<&'static str>().copied() {
        Some("Unsupported asset" | "Unsupported fee asset") => (
            "unsupported_fee_asset",
            "This relayer does not accept this fee asset. Choose another fee asset or submit a self-paid transaction where supported.",
        ),
        Some("reference prices unavailable" | "Stale asset valuation") => (
            "reference_prices_unavailable",
            "Fresh prices for this fee asset are unavailable. Try another fee asset or retry shortly.",
        ),
        Some("network cost unavailable") => (
            "network_cost_unavailable",
            "The network cost could not be estimated. Retry shortly.",
        ),
        _ => ("quote_validation_failed", "Quote unavailable"),
    };
    (reason, message.into())
}
type ClientKeys = (Vec<u8>, Vec<(Vec<u8>, u32)>);
fn client_keys(api: &Api, peer: SocketAddr, headers: &HeaderMap) -> anyhow::Result<ClientKeys> {
    let ip = if api.config.trusted_proxies.contains(&peer.ip()) {
        anyhow::ensure!(
            headers.get_all("x-real-ip").iter().count() == 1,
            "Ambiguous trusted IP"
        );
        headers
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| anyhow::anyhow!("Missing trusted client IP"))?
            .parse::<IpAddr>()?
    } else {
        peer.ip()
    };
    let ip = ip.to_canonical();
    let (normalized, prefixes) = match ip {
        IpAddr::V4(v) => (v.to_string(), vec![(hex::encode(&v.octets()[..3]), 16)]),
        IpAddr::V6(v) => (
            hex::encode(&v.octets()[..8]),
            vec![
                (hex::encode(&v.octets()[..7]), 16),
                (hex::encode(&v.octets()[..6]), 64),
            ],
        ),
    };
    let mac = |text: String| {
        hex::decode(crypto::mac(&api.client_key, text.as_bytes())).expect("HMAC hex")
    };
    Ok((
        mac(format!("seal.client:{normalized}")),
        prefixes
            .into_iter()
            .map(|(prefix, n)| (mac(format!("seal.prefix:{prefix}")), n))
            .collect(),
    ))
}
#[cfg(test)]
pub(crate) fn client_identity(
    api: &Api,
    peer: SocketAddr,
    headers: &HeaderMap,
) -> anyhow::Result<Vec<u8>> {
    Ok(client_keys(api, peer, headers)?.0)
}

fn retry_response(seconds: impl std::fmt::Display, message: &str) -> Response {
    let mut response = fail(StatusCode::TOO_MANY_REQUESTS, message);
    response
        .headers_mut()
        .insert("retry-after", seconds.to_string().parse().unwrap());
    response
}

fn cooldown(seconds: u64) -> Response {
    retry_response(
        seconds,
        "Intent service cooldown. Keep this proof and retry after the indicated delay.",
    )
}
/// How long one client waits between two admitted writes of one kind.
const COOLDOWN_SECONDS: u64 = 15;
/// A quote changes nothing and already costs its work, and the app asks two back to back (a
/// withdrawal and its unwrap, a split and the order it prepares): its cooldown is brief, so the
/// second is not refused and a person reviewing again is not made to wait.
const QUOTE_COOLDOWN_SECONDS: u64 = 2;

/// The cooldown of one kind of write.
fn cooldown_seconds(kind: &str) -> u64 {
    if kind == "quote" {
        QUOTE_COOLDOWN_SECONDS
    } else {
        COOLDOWN_SECONDS
    }
}

async fn quote(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > 1024 {
        return fail(StatusCode::PAYLOAD_TOO_LARGE, "Quote request too large");
    }
    // An incompatible quote (`feeAsset`, `settle`, ...) is refused before it costs work.
    if let Ok(value) = serde_json::from_slice::<Value>(&body) {
        if value.get("feeAsset").is_some() || value.get("batch").is_some() {
            return refuse(WireError::UnsupportedFormat);
        }
        if let Some(Err(error)) = value["operation"].as_str().map(relay::operation) {
            return refuse(error);
        }
    }
    // A batch quote answers every slot at once, from the same hot prices, with its own cooldown
    // apart from the direct quote a review asks beside it (as an RFQ quote has); each still needs
    // its own work.
    let Ok(input) = wire::parse::<relay::QuoteRequest>(&body, 1024) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid quote request");
    };
    let batch = input.route == relay::Route::Batch;
    if batch
        && (api.batch.is_none() || !relay::BATCH_OPERATIONS.contains(&input.operation.as_str()))
    {
        return refuse(WireError::UnsupportedOperation);
    }
    if batch && input.timeout_seconds.is_some() {
        return fail(
            StatusCode::BAD_REQUEST,
            "A batch quote answers every window /relay/info lists: ask without timeoutSeconds",
        );
    }
    if !batch
        && input.timeout_seconds.is_some_and(|seconds| {
            !(quote::DIRECT_INCLUSION_SECONDS..=quote::MAX_RELAYED_SECONDS).contains(&seconds)
        })
    {
        return fail(
            StatusCode::BAD_REQUEST,
            "Intent timeout must be between 24 and 600 seconds",
        );
    }
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    if let Err(error) = quote::Terms::market(
        &api.config,
        &input.operation,
        input.fee_position,
        input.route,
    ) {
        return quote_refused(&error, &input);
    }
    if let Some(response) = api.admit_rpc(&client, work, RpcRoute::Grid { batch }) {
        return response;
    }
    let Some(fee_key) = &api.fee_key else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "Quote unavailable");
    };
    if batch {
        // Every tier at every window in one answer, from one head and one gas price: the review
        // shows them all at once, and the client submits the one picked.
        return match api
            .fee_grid
            .batch(
                &api.config,
                &api.rpc.background(),
                &api.quote_key,
                fee_key,
                &input.operation,
                input.fee_position,
                input.new_root,
            )
            .await
        {
            Ok(quotes) => {
                let first_window = quotes.first().map(|slot| slot.window);
                let fees = quotes
                    .iter()
                    .filter(|slot| Some(slot.window) == first_window)
                    .map(|slot| json!({"tier":slot.quote.tier,"fee":slot.quote.fee}))
                    .collect::<Vec<_>>();
                direct::log(
                    "batch quotes issued",
                    json!({"operation":input.operation,"feePosition":input.fee_position,"newRoot":input.new_root,"quotes":quotes.len(),"tiers":fees}),
                );
                Json(relay::BatchQuotes { quotes }).into_response()
            }
            Err(error) => quote_refused(&error, &input),
        };
    }
    match api
        .fee_grid
        .direct(
            &api.config,
            &api.rpc.background(),
            &api.quote_key,
            fee_key,
            &input.operation,
            input.fee_position,
            input.new_root,
            input.timeout_seconds.unwrap_or(DEFAULT_INTENT_SECONDS),
        )
        .await
    {
        Ok(q) => {
            direct::log("quote issued", json!({"operation":q.operation}));
            Json(q).into_response()
        }
        Err(error) => quote_refused(&error, &input),
    }
}
/// The answer to a quote request that could not be priced: a wire refusal as such, anything else
/// as its client-facing reason (`quote_failure`).
fn quote_refused(error: &anyhow::Error, input: &relay::QuoteRequest) -> Response {
    if let Some(error) = error.downcast_ref::<WireError>() {
        return refuse(*error);
    }
    let (reason, message) = quote_failure(error);
    direct::log(
        "quote unavailable",
        json!({"operation":input.operation,"reason":reason}),
    );
    fail(StatusCode::UNPROCESSABLE_ENTITY, &message)
}
/// `GET /relay/batch`: the batch queue as the engine last reported it (`batch::queue`), or that
/// the route is off. Public, from memory, cached for half a block.
async fn batch_queue(State(api): State<Arc<Api>>) -> Response {
    let value = match &api.batch {
        Some(route) => route.report.read().await.clone(),
        None => crate::batch::queue::off("off"),
    };
    (
        [(axum::http::header::CACHE_CONTROL, "public, max-age=6")],
        Json(value),
    )
        .into_response()
}
async fn submit(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let Ok(input) = wire::parse::<admission::Enqueue>(&body, wire::MAX_BODY) else {
        // Distinguish an unsupported envelope version from a malformed body.
        let version = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|value| value["envelope"]["version"].as_u64());
        if version.is_some_and(|v| v != u64::from(relay::ENVELOPE_FORMAT)) {
            return refuse(WireError::UnsupportedFormat);
        }
        return admission::AdmissionError::Invalid.into_response();
    };
    if let Err(error) = input.envelope.parts() {
        return match error.downcast_ref::<WireError>() {
            Some(WireError::UnsupportedFormat) => refuse(WireError::UnsupportedFormat),
            _ => admission::AdmissionError::Invalid.into_response(),
        };
    }
    if input
        .quote
        .authenticate_retry(&api.config, &api.quote_key)
        .is_err()
    {
        return admission::AdmissionError::Invalid.into_response();
    }
    if let Some(response) = api.admit_write(&client, work, Some(("submit", None))) {
        return response;
    }
    let value: Value = serde_json::from_slice(&body).expect("validated JSON");
    let response = if input.quote.route == relay::Route::Batch {
        batch_enqueue(&api, &input, &value).await
    } else {
        enqueue(&api, &input, Some(value)).await
    };
    if response.status() != StatusCode::ACCEPTED {
        return response;
    }
    // A signed receipt over the exact body: with the chain, evidence of acceptance.
    let (parts, answer) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(answer, 65536).await else {
        return admission::AdmissionError::Unavailable.into_response();
    };
    let mut value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if let (Some(fields), Ok(quoted)) = (value.as_object_mut(), input.quote.signing_bytes())
        && let Ok(receipt) = quote::signing::acceptance(&api.quote_key, &quoted, &body, now())
    {
        fields.insert("receipt".into(), receipt);
    }
    let mut response = (parts.status, Json(value)).into_response();
    if let Some(retry) = parts.headers.get("retry-after") {
        response.headers_mut().insert("retry-after", retry.clone());
    }
    response
}

/// Hands a checked, sealed submission to the execution engine. `raw` is the submission as the
/// client sent it, which the engine journals; `None` journals `input` itself.
pub(crate) async fn enqueue(api: &Api, input: &admission::Enqueue, raw: Option<Value>) -> Response {
    super::metrics::METRICS.admission("submitted");
    let Some(direct) = &api.direct else {
        return admission::AdmissionError::Unavailable.into_response();
    };
    let value = match raw {
        Some(value) => value,
        None => match serde_json::to_value(input) {
            Ok(value) => value,
            Err(_) => return admission::AdmissionError::Invalid.into_response(),
        },
    };
    match direct.submit(value).await {
        Ok(status) => {
            super::metrics::METRICS.admission("accepted");
            (StatusCode::ACCEPTED, Json(status)).into_response()
        }
        Err(error) => admission::AdmissionError::from_execution(error).into_response(),
    }
}

/// Hands a batch submission to the batch route's admission (`batch::admission`).
async fn batch_enqueue(api: &Api, input: &admission::Enqueue, raw: &Value) -> Response {
    super::metrics::METRICS.admission("submitted");
    let Some(batch) = &api.batch else {
        return refuse(WireError::UnsupportedOperation);
    };
    match batch.admission.admit(input, raw).await {
        Ok(status) => {
            super::metrics::METRICS.admission("accepted");
            (StatusCode::ACCEPTED, Json(status)).into_response()
        }
        Err(error) => admission::AdmissionError::from_execution(error).into_response(),
    }
}

async fn status(State(api): State<Arc<Api>>, Path(id): Path<String>) -> Response {
    if let Some(batch) = &api.batch
        && let Some(status) = batch.status(&id).await
    {
        return Json(status).into_response();
    }
    let Some(direct) = &api.direct else {
        return admission::AdmissionError::Unavailable.into_response();
    };
    match direct.status(&id).await {
        Ok(value) => Json(value).into_response(),
        Err(_) => fail(StatusCode::BAD_REQUEST, "Invalid capability"),
    }
}
async fn info(State(api): State<Arc<Api>>) -> Json<Value> {
    let config = &api.config;
    let positions: Vec<Value> = config
        .positions
        .iter()
        .filter(|position| config.assets.contains_key(&position.token))
        .map(|position| {
            json!({"id":position.id,"token":position.token,"mode":position.mode_number(),
                "symbol":position.symbol,"decimals":position.decimals})
        })
        .collect();
    let mut info = json!({
        "stack": "hash-based",
        "chainId": config.chain_id.to_string(),
        "pool": config.pool,
        "relayer": config.executor,
        "transport": "private-queue",
        "submissionKey": config.submission_key,
        "envelopeFormat": relay::ENVELOPE_FORMAT,
        "sizeClasses": relay::CLASS_BYTES,
        "maxBodyBytes": wire::MAX_BODY,
        "operations": config.action_gas.keys().collect::<Vec<_>>(),
        "positions": positions,
        "defaultTimeoutSeconds": DEFAULT_INTENT_SECONDS,
        "maxTimeoutSeconds": quote::MAX_RELAYED_SECONDS,
        "memos": {"bytes": relay::MEMO_BYTES, "provisionalSeconds": crate::storage::delivery::PROVISIONAL_SECONDS},
        "history": {"fromBlock": config.deployment_block, "tip": api.history.tip()},
        "mode": config.mode,
        // The inputs this relayer prices with, as the Gas Station page shows them.
        "pricing": quote::pricing_info(config),
        "quoteSigner": api.quote_signer(),
    });
    if let Some(scope) = super::deposit_addresses::scope(&api) {
        info["depositAddresses"] = json!({
            "factory": scope.factory,
            "expireDays": config.deposit_sweeps.expire_days,
        });
    }
    // Where batches settle: the route a quote may ask for with `route: "batch"`.
    if let Some(route) = &api.batch {
        info["batch"] = route.info(config);
    }
    Json(info)
}
/// The API as the onion service serves it, beside the site on the same origin. Every request is
/// marked as onion traffic, so it gets the onion budget instead of a per-address one.
pub fn onion_router(api: Arc<Api>) -> Router {
    router(api).layer(Extension(Onion))
}
pub fn router(api: Arc<Api>) -> Router {
    Router::new()
        .route("/healthz", get(|| async { Json(json!({"ok":true})) }))
        .route("/relay/health", get(super::health::health))
        .route("/relay/metrics", get(super::metrics::metrics))
        .route("/relay/checks", get(super::checks::checks))
        .route("/relay/info", get(info))
        .route("/relay/intents", get(book::list).post(book::submit))
        .route("/relay/intents/cancel", post(book::cancel))
        .route("/relay/intents/quote", post(book::quote))
        .route("/relay/intents/{id}", get(book::status))
        .route("/relay/quote", post(quote))
        .route("/relay/submit", post(submit))
        .route("/relay/status/{id}", get(status))
        .route("/relay/batch", get(batch_queue))
        // Market routes: each answers that it is not offered while its configuration is absent.
        .route(
            "/relay/deposit-addresses",
            post(super::deposit_addresses::register),
        )
        .route(
            "/relay/deposit-addresses/{address}",
            get(super::deposit_addresses::status),
        )
        .route("/relay/margin", post(super::margin::submit))
        .route("/relay/margin/quote", post(super::margin::quote_open))
        .route("/relay/deposits", post(super::deposits::submit))
        .route("/relay/deposits/quote", post(super::deposits::quote))
        .route("/relay/deposits/{id}", get(super::deposits::status))
        .route(
            "/relay/rfq/makers",
            get(super::rfq::makers).post(super::rfq::gone),
        )
        .route("/relay/rfq/quote", post(super::rfq::quote))
        .route("/relay/rfq/accept", post(super::rfq::accept))
        .route("/relay/rfq/trades/{hash}", get(super::rfq::trade))
        // Unsupported RFQ routes.
        .route(
            "/relay/rfq/messages",
            get(super::rfq::gone).post(super::rfq::gone),
        )
        .route("/relay/rfq/submit", post(super::rfq::gone))
        .route("/memos/feed", get(super::feed::feed))
        .route(
            "/memos/{hash}",
            get(super::memos::get).put(super::memos::put),
        )
        .route("/history/logs", get(super::history::logs))
        .route("/archive/batch", post(archive_gone))
        .route("/archive/blobs/{hash}", get(archive_gone))
        .route("/archive/feed", get(archive_gone))
        .route("/archive/logs", get(archive_gone))
        .route("/archive/health", get(delivery_health))
        .merge(super::backup::routes())
        .merge(crate::dispenser::routes(&api))
        .layer(DefaultBodyLimit::max(wire::MAX_BODY))
        .layer(middleware::from_fn_with_state(api.clone(), guard))
        .with_state(api)
}

async fn guard(
    State(api): State<Arc<Api>>,
    peer: ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let public_book = public_read_request(&request);
    let status = status_path(request.uri().path());
    let mut response = guard_inner(State(api), peer, request, next).await;
    let headers = response.headers_mut();
    let cache = if status {
        format!("public, max-age={}", super::health::CACHE_SECONDS)
    } else {
        "no-store".into()
    };
    headers.insert(header::CACHE_CONTROL, cache.parse().unwrap());
    headers.insert("referrer-policy", "no-referrer".parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    // Every origin may read every answer. No credentials are allowed, and none are used.
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*".parse().unwrap());
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        "Retry-After".parse().unwrap(),
    );
    if public_book {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, HEAD, OPTIONS".parse().unwrap(),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "content-type".parse().unwrap(),
        );
        headers.insert(
            "cross-origin-resource-policy",
            "cross-origin".parse().unwrap(),
        );
    } else {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, POST, PUT, OPTIONS".parse().unwrap(),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "content-type, x-seal-work".parse().unwrap(),
        );
        headers.insert(
            "cross-origin-resource-policy",
            "same-origin".parse().unwrap(),
        );
    }
    response
}

async fn delivery_health(State(api): State<Arc<Api>>) -> Response {
    let Some(store) = &api.delivery else {
        return fail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Transfer delivery unavailable",
        );
    };
    let health = store.health().await;
    (
        if health["readable"] == true && health["writable"] == true {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(health),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_book_abuse_timeout_is_isolated_and_does_not_extend() {
        let mut limit = BookReadLimit::default();
        let time = 121;
        for _ in 0..BOOK_READS_PER_MINUTE {
            assert_eq!(limit.retry_after(vec![1], time), None);
        }
        for _ in BOOK_READS_PER_MINUTE..BOOK_ABUSE_PER_MINUTE {
            assert_eq!(limit.retry_after(vec![1], time), Some(59));
        }
        assert_eq!(limit.retry_after(vec![1], time), Some(3600));
        assert_eq!(limit.retry_after(vec![1], time + 70), Some(3530));
        assert_eq!(limit.retry_after(vec![2], time + 70), None);
        assert_eq!(limit.retry_after(vec![1], time + 3600), None);
    }

    #[test]
    fn onion_traffic_shares_one_budget_that_renews_each_minute() {
        let mut budget = (0, 0);
        let time = 120;
        for _ in 0..ONION_REQUESTS_PER_MINUTE {
            assert_eq!(onion_retry_after(&mut budget, time), None);
        }
        assert_eq!(onion_retry_after(&mut budget, time + 15), Some(45));
        assert_eq!(onion_retry_after(&mut budget, time + 60), None);
    }

    #[test]
    fn spent_work_is_refused_until_its_epoch_expires() {
        let mut stamps = Stamps::default();
        let time = 1_000_000;
        assert!(stamps.spend([1; 32], time + 600, time));
        assert!(stamps.spent(&[1; 32], time));
        assert!(!stamps.spend([1; 32], time + 600, time + 1));
        assert!(stamps.spend([2; 32], time + 600, time));
        // Expired work is forgotten; by then its epoch no longer passes the admission check.
        assert!(!stamps.spent(&[1; 32], time + 600));
        assert!(stamps.spend([3; 32], time + 900, time + 300));
        assert!(stamps.spent(&[1; 32], time + 599));
        assert!(stamps.spend([4; 32], time + 1200, time + 600));
        assert!(stamps.spent(&[3; 32], time + 600));
    }

    fn test_api(change: impl FnOnce(&mut Config)) -> Arc<Api> {
        let mut config = crate::tests::support::config();
        change(&mut config);
        config.validate().unwrap();
        let rpc = Rpc::at("http://127.0.0.1:1".into()).unwrap();
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        Arc::new(Api::new(config, rpc, pool, [7; 32], [8; 32]))
    }

    #[tokio::test]
    async fn startup_proxy_check_accepts_the_relay_info_response() {
        let api = test_api(|_| {});
        let executor = api.config.executor;
        let Json(body) = info(State(api)).await;
        assert_eq!(
            crate::runtime::public_check::problem("/relay/info", 200, Some(&body), executor),
            None
        );
    }

    #[test]
    fn work_grows_one_bit_per_doubling_of_admitted_writes_and_falls_back_when_idle() {
        assert_eq!(work_difficulty(16, 20, 300, 0), 16);
        assert_eq!(work_difficulty(16, 20, 300, 300), 16);
        assert_eq!(work_difficulty(16, 20, 300, 301), 17);
        assert_eq!(work_difficulty(16, 20, 300, 600), 18);
        assert_eq!(work_difficulty(16, 20, 300, 1_199), 18);
        assert_eq!(work_difficulty(16, 20, 300, 1_200), 19);
        assert_eq!(work_difficulty(16, 20, 300, u32::MAX), 20);
        // A threshold of 0 keeps the configured work.
        assert_eq!(work_difficulty(16, 20, 0, u32::MAX), 16);

        let mut load = WorkLoad::default();
        let minute = 60 * 1_000;
        for _ in 0..40 {
            load.record(minute);
        }
        assert_eq!(load.rate(minute + 59), 40);
        // The next minute remembers the last; one idle minute later the load is gone.
        assert_eq!(load.rate(minute + 60), 40);
        load.record(minute + 61);
        assert_eq!(load.rate(minute + 61), 40);
        assert_eq!(load.rate(minute + 120), 1);
        assert_eq!(load.rate(minute + 180), 0);
        for _ in 0..5 {
            load.record(minute + 180);
        }
        // A gap of several minutes forgets everything before it.
        assert_eq!(load.rate(minute + 600), 0);
    }

    /// A challenge's work at exactly `bits` zero bits, no more, so a rise in cost refuses it.
    fn exact_work(challenge: &Value, path: &str, body: &[u8], bits: usize) -> String {
        let token = challenge["admission"]["token"].as_str().unwrap();
        (0u64..)
            .find_map(|n| {
                let nonce = format!("{n:024x}");
                let mut h = Sha256::new();
                h.update(format!("seal.admission:{token}:{path}:"));
                h.update(Sha256::digest(body));
                h.update(format!(":{nonce}"));
                let digest = h.finalize();
                let whole = digest.iter().take_while(|b| **b == 0).count();
                let zeros = whole * 8 + digest.get(whole).map_or(0, |b| b.leading_zeros() as usize);
                (zeros == bits).then(|| format!("{token}:{nonce}"))
            })
            .unwrap()
    }

    #[test]
    fn under_load_the_challenge_asks_for_more_work_and_short_work_is_refused() {
        let api = test_api(|c| {
            c.work_difficulty = 4;
            c.limits.work_load_per_minute = 10;
        });
        let difficulty = || api.challenge()["admission"]["difficulty"].as_u64().unwrap();
        assert_eq!(difficulty(), 4);
        let idle = api.challenge();
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-seal-work",
            exact_work(&idle, "/relay/quote", b"{}", 4).parse().unwrap(),
        );
        assert!(api.admitted(&headers, "/relay/quote", b"{}").is_some());
        for _ in 0..11 {
            api.load.lock().unwrap().record(now());
        }
        assert_eq!(difficulty(), 5);
        // Work done at the idle cost is short now and is asked for again.
        assert!(api.admitted(&headers, "/relay/quote", b"{}").is_none());
        for _ in 0..10_000 {
            api.load.lock().unwrap().record(now());
        }
        // Bounded: four bits over the configured work unless `maxWorkDifficulty` says otherwise.
        assert_eq!(difficulty(), 8);
        let capped = test_api(|c| {
            c.work_difficulty = 4;
            c.limits.work_load_per_minute = 10;
            c.limits.max_work_difficulty = Some(6);
        });
        for _ in 0..10_000 {
            capped.load.lock().unwrap().record(now());
        }
        assert_eq!(capped.difficulty(), 6);
        // Spent work counts as load; refused work does not.
        let counted = test_api(|c| c.limits.work_load_per_minute = 1);
        let challenge = counted.challenge();
        for body in [&b"{\"a\":1}"[..], b"{\"a\":2}"] {
            let mut headers = HeaderMap::new();
            let work = crate::tests::support::solve_work(&challenge, "/relay/quote", body);
            headers.insert("x-seal-work", work.parse().unwrap());
            assert!(
                counted
                    .admitted(&headers, "/relay/quote", body)
                    .is_some_and(|work| counted.spend(work))
            );
            assert!(
                !counted
                    .admitted(&headers, "/relay/quote", body)
                    .is_some_and(|work| counted.spend(work))
            );
        }
        assert_eq!(counted.load.lock().unwrap().rate(now()), 2);
    }

    fn get_from(path: &str, client: &str) -> axum::http::Request<axum::body::Body> {
        axum::http::Request::builder()
            .uri(path)
            .extension(ConnectInfo(
                format!("{client}:1").parse::<SocketAddr>().unwrap(),
            ))
            .body(axum::body::Body::empty())
            .unwrap()
    }

    #[test]
    fn reads_served_from_memory_take_no_slot() {
        let request = |method: Method, path: &str| {
            axum::http::Request::builder()
                .method(method)
                .uri(path)
                .body(axum::body::Body::empty())
                .unwrap()
        };
        for path in [
            "/healthz",
            "/relay/info",
            "/relay/metrics",
            "/history/logs",
            "/memos/feed",
            "/relay/status/abc",
        ] {
            assert!(slot_free(&request(Method::GET, path)), "{path}");
        }
        for (method, path) in [
            (Method::POST, "/relay/quote"),
            (Method::POST, "/relay/submit"),
            (Method::POST, "/relay/info"),
            (Method::GET, "/archive/health"),
            (Method::GET, "/relay/deposit-addresses/0x01"),
        ] {
            assert!(!slot_free(&request(method, path)), "{path}");
        }
    }

    #[tokio::test]
    async fn memory_reads_are_answered_while_every_slot_is_held() {
        use tower::ServiceExt;
        let api = test_api(|c| c.limits.slot_wait_millis = 50);
        let app = router(api.clone());
        let _held = api.slots.try_acquire_many(32).unwrap();
        for path in ["/healthz", "/relay/info", "/relay/metrics"] {
            let response = app
                .clone()
                .oneshot(get_from(path, "192.0.2.9"))
                .await
                .unwrap();
            assert_eq!(response.status(), 200, "{path}");
        }
        // No history is loaded here: the handler answers, not the slot guard.
        let logs = app
            .clone()
            .oneshot(get_from("/history/logs?after=0&limit=1", "192.0.2.9"))
            .await
            .unwrap();
        let body = axum::body::to_bytes(logs.into_body(), 4096).await.unwrap();
        assert!(!String::from_utf8_lossy(&body).contains("service_at_capacity"));
    }

    #[tokio::test]
    async fn a_request_waits_briefly_for_a_slot_then_is_refused_with_retry_after() {
        use tower::ServiceExt;
        let api = test_api(|c| {
            c.limits.request_slots = 2;
            c.limits.slot_wait_millis = 300;
        });
        let app = router(api.clone());
        let quote = || {
            axum::http::Request::builder()
                .method(Method::POST)
                .uri("/relay/quote")
                .header(header::CONTENT_TYPE, "application/json")
                .extension(ConnectInfo("192.0.2.5:1".parse::<SocketAddr>().unwrap()))
                .body(axum::body::Body::from("{}"))
                .unwrap()
        };
        let held = api.slots.try_acquire_many(2).unwrap();
        let started = Instant::now();
        let refused = app.clone().oneshot(quote()).await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(300));
        assert_eq!(refused.status(), 503);
        assert_eq!(refused.headers()[header::RETRY_AFTER], "2");
        let body = axum::body::to_bytes(refused.into_body(), 4096)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("service_at_capacity"));
        // A slot freed during the wait is taken: the quote reaches its handler, which validates the quote body.
        let release = async move {
            time::sleep(Duration::from_millis(100)).await;
            drop(held);
        };
        let ((), admitted) = tokio::join!(release, app.clone().oneshot(quote()));
        assert_eq!(admitted.unwrap().status(), 400);
    }

    #[test]
    fn a_new_client_evicts_the_one_seen_least_recently_instead_of_being_refused() {
        let at = Instant::now();
        let mut limit = RateLimit::new(3);
        for client in [b"a", b"b", b"c"] {
            assert!(limit.take(client, Budget::General, at).is_ok());
        }
        // `a` is seen again, so `b` is now the least recently seen.
        assert!(limit.take(b"a", Budget::General, at).is_ok());
        assert!(limit.take(b"d", Budget::General, at).is_ok());
        assert_eq!(limit.clients.len(), 3);
        assert!(!limit.clients.contains(b"b".as_slice()));
        for client in [b"a", b"c", b"d"] {
            assert!(limit.clients.contains(client.as_slice()));
        }
        // Many new clients are each admitted, and the map stays bounded.
        for client in 0u32..1_000 {
            assert!(
                limit
                    .take(&client.to_be_bytes(), Budget::General, at)
                    .is_ok()
            );
        }
        assert_eq!(limit.clients.len(), 3);
    }

    #[test]
    fn a_client_budget_refills_and_says_when_to_retry() {
        let at = Instant::now();
        let mut limit = RateLimit::new(8);
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE {
            assert!(limit.take(b"a", Budget::General, at).is_ok());
        }
        // 180 a minute refill one token every third of a second.
        assert_eq!(limit.take(b"a", Budget::General, at), Err(1));
        let later = at + Duration::from_millis(400);
        assert!(limit.take(b"a", Budget::General, later).is_ok());
        assert_eq!(limit.take(b"a", Budget::General, later), Err(1));
        // A minute later the whole budget is back, and no more.
        let minute = at + Duration::from_secs(120);
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE {
            assert!(limit.take(b"a", Budget::General, minute).is_ok());
        }
        assert!(limit.take(b"a", Budget::General, minute).is_err());
    }

    #[test]
    fn status_polls_have_their_own_budget() {
        let at = Instant::now();
        let mut limit = RateLimit::new(8);
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE {
            assert!(limit.take(b"a", Budget::General, at).is_ok());
        }
        assert!(limit.take(b"a", Budget::General, at).is_err());
        // A client over its general budget still polls its actions' status...
        for _ in 0..STATUS_POLLS_PER_MINUTE {
            assert!(limit.take(b"a", Budget::Status, at).is_ok());
        }
        // ...within the status budget's own limit.
        assert!(limit.take(b"a", Budget::Status, at).is_err());
        assert!(limit.take(b"b", Budget::Status, at).is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn status_polls_are_not_refused_when_the_general_budget_is_spent() {
        use tower::ServiceExt;
        let app = router(test_api(|c| c.limits.slot_wait_millis = 10));
        let mut refused = 0;
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE + 5 {
            let info = app
                .clone()
                .oneshot(get_from("/relay/info", "192.0.2.3"))
                .await;
            if info.unwrap().status() == 429 {
                refused += 1;
            }
        }
        assert!(refused >= 4);
        let status = app
            .clone()
            .oneshot(get_from("/relay/status/x", "192.0.2.3"))
            .await
            .unwrap();
        assert_ne!(status.status(), 429);
    }

    #[test]
    fn a_client_holds_at_most_its_write_slots_and_each_frees_when_it_ends() {
        let slots = WriteSlots::default();
        let first = slots.take(b"a", 2).unwrap();
        let second = slots.take(b"a", 2).unwrap();
        assert!(slots.take(b"a", 2).is_none());
        // Another client is not affected.
        let other = slots.take(b"b", 2).unwrap();
        assert_eq!(slots.in_progress(b"a"), 2);
        drop(first);
        assert_eq!(slots.in_progress(b"a"), 1);
        let third = slots.take(b"a", 2).unwrap();
        drop((second, third, other));
        assert_eq!(slots.in_progress(b"a"), 0);
        assert!(slots.0.lock().unwrap().is_empty());
    }

    /// Writes `request` on a fresh connection and returns it with the status of its answer, or
    /// the connection if no answer arrives in `wait`.
    async fn exchange(
        address: SocketAddr,
        request: &str,
        wait: Duration,
    ) -> (tokio::net::TcpStream, Option<u16>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = [0u8; 12];
        let status = match time::timeout(wait, stream.read_exact(&mut answer)).await {
            Ok(Ok(_)) => std::str::from_utf8(&answer[9..12])
                .ok()
                .and_then(|s| s.parse().ok()),
            _ => None,
        };
        (stream, status)
    }

    fn post(client: &str, length: usize, body: &str) -> String {
        format!(
            "POST /relay/quote HTTP/1.1\r\nhost: relay\r\nx-real-ip: {client}\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n\r\n{body}"
        )
    }

    #[tokio::test]
    async fn a_slow_body_holds_only_its_own_clients_slot_until_its_deadline() {
        let api = test_api(|c| {
            c.trusted_proxies = vec!["127.0.0.1".parse().unwrap()];
            c.limits.write_slots_per_client = 1;
            c.limits.body_read_seconds = 2;
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router(api).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let short = Duration::from_millis(300);
        // Ten clients each start a body and stall. Each holds its own write slot only.
        let mut stalled = Vec::new();
        for client in 1..=10 {
            let request = post(&format!("192.0.2.{client}"), 50, "{");
            let (stream, status) = exchange(address, &request, Duration::from_millis(30)).await;
            assert_eq!(status, None);
            stalled.push(stream);
        }
        // A stalled client has no second slot, but every other client still writes: the
        // service's eight shared slots were never taken by a body still on its way.
        let (_, status) = exchange(address, &post("192.0.2.1", 2, "{}"), short).await;
        assert_eq!(status, Some(429));
        let (_, status) = exchange(address, &post("192.0.2.77", 2, "{}"), short).await;
        assert_eq!(status, Some(400));
        // At the deadline each stalled body is answered and its slot freed.
        use tokio::io::AsyncReadExt;
        let mut answer = [0u8; 12];
        time::timeout(Duration::from_secs(3), stalled[0].read_exact(&mut answer))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&answer[9..12], b"408");
        let (_, status) = exchange(address, &post("192.0.2.1", 2, "{}"), short).await;
        assert_eq!(status, Some(400));
        server.abort();
    }

    #[tokio::test]
    async fn waiting_backup_reads_and_other_requests_do_not_hold_each_others_slots() {
        use tower::ServiceExt;
        let api = test_api(|c| c.limits.slot_wait_millis = 50);
        let app = router(api.clone());
        let backup = format!("/archive/backup/{}", "a".repeat(64));
        let get = |path: &str| {
            axum::http::Request::builder()
                .uri(path)
                .extension(ConnectInfo("192.0.2.1:1".parse::<SocketAddr>().unwrap()))
                .body(axum::body::Body::empty())
                .unwrap()
        };
        let body = |response: Response| async {
            let bytes = axum::body::to_bytes(response.into_body(), 4096).await;
            String::from_utf8(bytes.unwrap().to_vec()).unwrap()
        };
        // Every shared slot is in use: a backup read still reaches its handler.
        let held = api.slots.try_acquire_many(32).unwrap();
        let refused = app.clone().oneshot(get("/relay/status/x")).await.unwrap();
        assert_eq!(refused.status(), 503);
        let read = app.clone().oneshot(get(&backup)).await.unwrap();
        assert!(body(read).await.contains("Account backup unavailable"));
        drop(held);
        // Every backup read is waiting for a peer: other requests still go through.
        let held = api.backup_reads.try_acquire_many(16).unwrap();
        let read = app.clone().oneshot(get(&backup)).await.unwrap();
        assert!(!body(read).await.contains("Account backup unavailable"));
        let info = app.clone().oneshot(get("/relay/info")).await.unwrap();
        assert_eq!(info.status(), 200);
        drop(held);
    }

    #[tokio::test(start_paused = true)]
    async fn each_tor_circuit_is_held_to_a_clients_limits_inside_the_onion_budget() {
        use tower::ServiceExt;
        let app = onion_router(test_api(|_| {}));
        let from = |peer: &str| {
            axum::http::Request::builder()
                .uri("/relay/info")
                .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
                .body(axum::body::Body::empty())
                .unwrap()
        };
        let circuit = "[fc00:dead:beef:4dad::1:1]:1";
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE {
            assert_eq!(
                app.clone().oneshot(from(circuit)).await.unwrap().status(),
                200
            );
        }
        let limited = app.clone().oneshot(from(circuit)).await.unwrap();
        assert_eq!(limited.status(), 429);
        let retry: u64 = limited.headers()[header::RETRY_AFTER]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!((1..=60).contains(&retry), "{retry}");
        // Another circuit, and the onion clients tor names no circuit for, are unaffected.
        let other = app
            .clone()
            .oneshot(from("[fc00:dead:beef:4dad::1:2]:1"))
            .await
            .unwrap();
        assert_eq!(other.status(), 200);
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE + 20 {
            let shared = app.clone().oneshot(from("127.0.0.1:1")).await.unwrap();
            assert_eq!(shared.status(), 200);
        }
    }

    fn client(id: u8) -> Client {
        Client {
            identity: vec![id; 32],
            prefixes: vec![],
            onion: false,
        }
    }

    fn stamp(sequence: u32) -> Work {
        Work {
            digest: Sha256::digest(sequence.to_be_bytes()).into(),
            expiry: (now() / 300 + 2) * 300,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn validated_writes_preserve_work_until_their_own_cooldown_expires() {
        let api = test_api(|_| {});
        let first = client(1);
        let second = client(2);
        let pair = |subject: &'static [u8]| Some(("rfq-accept", Some(subject)));
        assert!(
            api.admit_write(&first, stamp(1), pair(b"quote-a"))
                .is_none()
        );
        assert!(
            api.admit_write(&first, stamp(2), pair(b"quote-b"))
                .is_none()
        );
        assert!(
            api.admit_write(&second, stamp(3), pair(b"quote-a"))
                .is_none()
        );
        let held = api.admit_write(&first, stamp(4), pair(b"quote-a")).unwrap();
        assert_eq!(held.headers()["retry-after"], "15");
        assert!(
            api.admit_write(&first, stamp(5), Some(("quote", None)))
                .is_none()
        );
        let held = api
            .admit_write(&first, stamp(6), Some(("quote", None)))
            .unwrap();
        assert_eq!(held.headers()["retry-after"], "2");
        time::advance(Duration::from_secs(2)).await;
        assert!(
            api.admit_write(&first, stamp(6), Some(("quote", None)))
                .is_none()
        );
        time::advance(Duration::from_secs(13)).await;
        assert!(
            api.admit_write(&first, stamp(4), pair(b"quote-a"))
                .is_none()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn stamp_budget_is_shared_across_write_routes_and_refills_without_spending_refused_work()
    {
        let api = test_api(|_| {});
        let first = client(1);
        let second = client(2);
        for i in 0..CLIENT_WRITES_PER_MINUTE - 1 {
            assert!(api.admit_write(&first, stamp(i), None).is_none());
        }
        assert!(api.admit_backup_attempt(&first).is_none());
        let pending = stamp(100);
        let limit = api.admit_write(&first, pending, None).unwrap();
        assert_eq!(limit.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(limit.headers()["retry-after"], "1");
        assert!(api.admit_write(&second, stamp(101), None).is_none());
        time::advance(Duration::from_secs(1)).await;
        assert!(api.admit_write(&first, pending, None).is_none());
    }

    // Count real JSON-RPC calls at the local test provider. An extra arrival
    // during the first price read must wait for it, then sign its own quote.
    #[tokio::test]
    async fn concurrent_clients_share_cold_price_reads_but_get_distinct_quotes() {
        use crate::tests::support;
        use std::sync::atomic::Ordering;

        async fn issue(count: u8) -> usize {
            let api = test_api(|_| {});
            let (rpc, chain, server) = support::mock_for(&api.config).await;
            chain.latency_ms.store(2, Ordering::SeqCst);
            let mut jobs = tokio::task::JoinSet::new();
            for id in 0..count {
                let api = api.clone();
                let rpc = rpc.background();
                jobs.spawn(async move {
                    let route = RpcRoute::Grid { batch: false };
                    assert!(
                        api.admit_rpc(&client(id), stamp(id.into()), route)
                            .is_none()
                    );
                    let quote = api
                        .fee_grid
                        .direct(
                            &api.config,
                            &rpc,
                            &support::QUOTE_KEY,
                            &support::fee_key(),
                            "transfer",
                            support::position(),
                            false,
                            600,
                        )
                        .await
                        .unwrap();
                    quote
                        .authenticate(&api.config, &support::QUOTE_KEY)
                        .unwrap();
                    quote.id
                });
            }
            let mut distinct = std::collections::BTreeSet::new();
            while let Some(job) = jobs.join_next().await {
                assert!(distinct.insert(job.unwrap()));
            }
            assert_eq!(distinct.len(), usize::from(count));
            server.abort();
            chain.measured_calls.load(Ordering::SeqCst)
        }

        let single = issue(1).await;
        assert!(single > 0);
        assert_eq!(issue(32).await, single);
    }

    // Use the HTTP quote handler and the executor's five real JSON-RPC
    // reads against one local provider. A full FIFO ahead of the simulation
    // would take over two seconds even before the price read could start.
    #[tokio::test]
    async fn a_simulation_finishes_while_http_quotes_wait_for_the_shared_provider() {
        use crate::tests::support;
        use crate::transport::rpc::Limiter;
        use std::sync::atomic::Ordering;
        use tower::ServiceExt;

        let mut api = test_api(|_| {});
        let (provider, chain, server) = support::mock_for(&api.config).await;
        let head = provider.head(&api.config).await.unwrap();
        let rpc = Rpc::with_limiter(provider.url().to_owned(), Limiter::new(10.0, 4.0)).unwrap();
        let service = Arc::get_mut(&mut api).unwrap();
        service.rpc = rpc.clone();
        service.fee_key = Some(support::fee_key());
        let app = router(api.clone());
        chain.latency_ms.store(1, Ordering::SeqCst);

        // Queue background reads before the burst of quotes. The pressure
        // must persist even when all the quotes share a single price read.
        let mut reads = tokio::task::JoinSet::new();
        for _ in 0..25 {
            let rpc = rpc.background();
            let head = head.clone();
            reads.spawn(async move { rpc.canonical(&head).await.unwrap() });
        }
        let challenge = api.challenge();
        let request = |id: u8| {
            let path = "/relay/quote";
            let body =
                json!({"operation":"transfer", "feePosition":support::position()}).to_string();
            let work = support::solve_work(&challenge, path, body.as_bytes());
            axum::http::Request::builder()
                .method("POST")
                .uri(path)
                .header("content-type", "application/json")
                .header("x-seal-work", work)
                .extension(ConnectInfo(
                    format!("192.0.2.{id}:1234").parse::<SocketAddr>().unwrap(),
                ))
                .body(axum::body::Body::from(body))
                .unwrap()
        };
        let mut quotes = tokio::task::JoinSet::new();
        for id in 1..=8 {
            quotes.spawn(app.clone().oneshot(request(id)));
        }
        time::timeout(Duration::from_secs(1), async {
            while api.load.lock().unwrap().rate(now()) < 8
                || chain.measured_calls.load(Ordering::SeqCst) < 3
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        for id in 1..=8 {
            let extra = app.clone().oneshot(request(id)).await.unwrap();
            assert_eq!(extra.status(), StatusCode::TOO_MANY_REQUESTS);
        }
        let data = alloy::primitives::Bytes::from_static(&[2]);
        let simulated = time::timeout(
            Duration::from_millis(1500),
            rpc.simulate(&api.config, api.config.pool, &data, &head, 1),
        )
        .await
        .expect("simulation queued behind background work")
        .unwrap();
        assert_eq!(simulated.estimate, 100_000);
        assert_eq!(chain.peak_simulations.load(Ordering::SeqCst), 1);
        assert!(quotes.try_join_next().is_none());

        while let Some(read) = reads.join_next().await {
            read.unwrap();
        }
        let mut distinct = std::collections::BTreeSet::new();
        while let Some(answer) = quotes.join_next().await {
            let answer = answer.unwrap().unwrap();
            assert_eq!(answer.status(), StatusCode::OK);
            let body = axum::body::to_bytes(answer.into_body(), 16384)
                .await
                .unwrap();
            let quote: quote::Quote = serde_json::from_slice(&body).unwrap();
            quote.authenticate(&api.config, &api.quote_key).unwrap();
            assert!(distinct.insert(quote.id));
        }
        assert_eq!(distinct.len(), 8);
        server.abort();
    }

    // Model the first upstream call from each accepted publication. Keep
    // virtual time frozen until all clients have queued for the same limiter.
    #[tokio::test(start_paused = true)]
    async fn full_client_budgets_leave_a_signing_slot_and_foreground_refills() {
        use crate::transport::rpc::{Limiter, Priority};
        let api = test_api(|_| {});
        let limiter = Arc::new(Limiter::new(10.0, 4.0));
        let (started, mut ready) = tokio::sync::mpsc::unbounded_channel();
        let mut jobs = tokio::task::JoinSet::new();
        let start = Instant::now();
        for id in 0..8 {
            for i in 0..30 {
                let request = stamp(100 * u32::from(id) + i);
                assert!(
                    api.admit_rpc(&client(id), request, RpcRoute::Publish)
                        .is_none()
                );
                let limiter = limiter.clone();
                let started = started.clone();
                jobs.spawn(async move {
                    started.send(()).unwrap();
                    drop(started);
                    limiter.acquire(Priority::Background).await;
                });
            }
            let next = stamp(100 * u32::from(id) + 30);
            assert_eq!(
                api.admit_rpc(&client(id), next, RpcRoute::Publish)
                    .unwrap()
                    .status(),
                StatusCode::TOO_MANY_REQUESTS
            );
        }
        drop(started);
        let mut queued = 0;
        while ready.recv().await.is_some() {
            queued += 1;
        }
        assert_eq!(queued, 240);
        let mut completed = 0;
        while let Some(job) = jobs.try_join_next() {
            job.unwrap();
            completed += 1;
        }
        assert_eq!(completed, 3);
        assert!(
            api.admit_write(&client(9), stamp(999), Some(("submit", None)))
                .is_none()
        );
        limiter.acquire(Priority::Foreground).await;
        assert_eq!(start.elapsed(), Duration::ZERO);
        for _ in 0..3 {
            limiter.acquire(Priority::Foreground).await;
        }
        assert!(start.elapsed() <= Duration::from_millis(310));
        assert!(jobs.try_join_next().is_none());
        while let Some(job) = jobs.join_next().await {
            job.unwrap();
            completed += 1;
        }
        assert_eq!(completed, queued);
    }

    #[tokio::test(start_paused = true)]
    async fn public_rpc_credits_charge_routes_without_spending_refused_stamps_or_write_slots() {
        let api = test_api(|_| {});
        let first = client(1);
        let second = client(2);
        // Thirty publications spend 120 credits but only half the write bucket.
        for i in 0..30 {
            assert!(api.admit_rpc(&first, stamp(i), RpcRoute::Publish).is_none());
        }
        let pending = stamp(30);
        let held = api.admit_rpc(&first, pending, RpcRoute::SwapQuote).unwrap();
        assert_eq!(held.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(held.headers()["retry-after"], "3");
        assert!(
            api.admit_rpc(&second, stamp(31), RpcRoute::SwapQuote)
                .is_none()
        );
        assert!(
            api.admit_write(&first, stamp(32), Some(("submit", None)))
                .is_none()
        );
        assert!(api.admit_backup_attempt(&first).is_none());
        time::advance(Duration::from_millis(2500)).await;
        let held = api.admit_rpc(&first, pending, RpcRoute::SwapQuote).unwrap();
        assert_eq!(held.headers()["retry-after"], "1");
        time::advance(Duration::from_millis(500)).await;
        assert!(
            api.admit_rpc(&first, pending, RpcRoute::SwapQuote)
                .is_none()
        );
        let mut clients = api.clients.lock().unwrap();
        let budget = clients.entry(&first.identity, Instant::now());
        assert_eq!(budget.rpc.unwrap().tokens, 0.0);
        assert_eq!(budget.writes.unwrap().tokens, 30.0);
    }

    #[tokio::test(start_paused = true)]
    async fn cooldown_and_invalid_work_do_not_drain_rpc_credits() {
        let api = test_api(|_| {});
        let source = client(1);
        let direct = RpcRoute::Grid { batch: false };
        let batch = RpcRoute::Grid { batch: true };
        assert!(api.admit_rpc(&source, stamp(0), direct).is_none());
        assert!(api.admit_rpc(&source, stamp(1), batch).is_none());
        let cooldown = api
            .admit_rpc(&source, stamp(2), RpcRoute::SwapQuote)
            .unwrap();
        assert_eq!(cooldown.headers()["retry-after"], "2");
        assert!(
            api.admit_rpc(&source, stamp(0), RpcRoute::Publish)
                .is_some()
        );
        assert!(api.admit_rpc(&source, stamp(2), RpcRoute::Cancel).is_none());
        let mut clients = api.clients.lock().unwrap();
        let budget = clients.entry(&source.identity, Instant::now());
        assert_eq!(budget.rpc.unwrap().tokens, 115.0);
        assert_eq!(budget.writes.unwrap().tokens, 57.0);
    }

    #[tokio::test(start_paused = true)]
    async fn table_pressure_and_rejected_requests_preserve_another_clients_budgets() {
        let api = test_api(|_| {});
        let capacity = NonZeroUsize::new(4).unwrap();
        *api.clients.lock().unwrap() = RateLimit::new(capacity.get());
        *api.prefixes.lock().unwrap() = LruCache::new(capacity);
        *api.book_reads.lock().unwrap() = BookReadLimit {
            readers: LruCache::new(capacity),
            blocked: LruCache::new(capacity),
        };
        for i in 0..40 {
            let mut next = client(i);
            next.prefixes = vec![(vec![i, 1], 16), (vec![i, 2], 64)];
            assert!(request_budget(&api, &next, false, false, Budget::General).is_none());
            assert!(request_budget(&api, &next, false, true, Budget::General).is_none());
            assert!(
                api.admit_write(&next, stamp(u32::from(i)), Some(("submit", None)))
                    .is_none()
            );
            let mut book = api.book_reads.lock().unwrap();
            book.readers.get_mut(&next.identity).unwrap().requests = BOOK_ABUSE_PER_MINUTE;
            assert!(book.retry_after(next.identity, now()).is_some());
        }
        let mut busy = client(50);
        busy.prefixes = vec![(vec![51], 16), (vec![52], 64)];
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE {
            assert!(request_budget(&api, &busy, false, false, Budget::General).is_none());
        }
        let tokens = api.prefixes.lock().unwrap().peek(&vec![51]).unwrap().tokens;
        assert_eq!(
            request_budget(&api, &busy, false, false, Budget::General)
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            api.prefixes.lock().unwrap().peek(&vec![51]).unwrap().tokens,
            tokens
        );
        let mut fresh = client(51);
        fresh.prefixes = busy.prefixes;
        assert!(request_budget(&api, &fresh, false, true, Budget::General).is_none());
        assert!(request_budget(&api, &fresh, false, false, Budget::General).is_none());
        assert!(
            api.admit_write(&fresh, stamp(200), Some(("submit", None)))
                .is_none()
        );
    }

    /// A circuit's refused requests never draw on the budget every Tor client shares: one circuit
    /// sending far past its own limit uses at most that limit of the onion budget.
    #[tokio::test(start_paused = true)]
    async fn one_tor_circuit_cannot_exhaust_the_shared_onion_budget() {
        use tower::ServiceExt;
        let api = test_api(|_| {});
        let app = onion_router(api.clone());
        let circuit = "[fc00:dead:beef:4dad::1:7]:1";
        let mut refused = 0;
        for _ in 0..CLIENT_REQUESTS_PER_MINUTE * 5 {
            let request = axum::http::Request::builder()
                .uri("/relay/info")
                .extension(ConnectInfo(circuit.parse::<SocketAddr>().unwrap()))
                .body(axum::body::Body::empty())
                .unwrap();
            if app.clone().oneshot(request).await.unwrap().status() == 429 {
                refused += 1;
            }
        }
        assert!(refused >= CLIENT_REQUESTS_PER_MINUTE * 3);
        assert!(api.onion.lock().unwrap().1 <= CLIENT_REQUESTS_PER_MINUTE);
    }

    #[test]
    fn quote_requests_name_a_fee_position() {
        let position = format!("\"feePosition\":\"0x{}\"", "00".repeat(32));
        for operation in relay::OPERATIONS {
            let body = format!("{{\"operation\":\"{operation}\",{position}}}");
            assert!(wire::parse::<relay::QuoteRequest>(body.as_bytes(), 1024).is_ok());
        }
        let body = format!("{{\"operation\":\"withdraw\",{position},\"batch\":1}}");
        assert!(wire::parse::<relay::QuoteRequest>(body.as_bytes(), 1024).is_err());
    }
}

#[cfg(test)]
mod body_limit_tests {
    use super::*;

    #[test]
    fn a_backup_gets_its_own_limit_under_every_path_it_is_served_at() {
        for base in super::super::backup::BASES {
            assert_eq!(
                body_limit(&format!("{base}/{}", "ab".repeat(32))),
                crate::storage::backup::MAX_BODY
            );
        }
        assert_eq!(
            body_limit(&format!("/memos/0x{}", "ab".repeat(32))),
            super::super::memos::MAX_BODY
        );
        assert_eq!(body_limit("/relay/submit"), wire::MAX_BODY);
        // Nothing else under /archive/ borrows the backup limit.
        assert_eq!(body_limit("/archive/backupx"), wire::MAX_BODY);
    }
}
