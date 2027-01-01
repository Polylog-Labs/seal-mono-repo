//! `seal-stark demo-batch` shows the batch path in the terminal (docs/hash-based/SPEC.md §A).
//! Use `--explain` for the proof statements and hash functions. All inputs are synthetic and local.
//!
//! 1. Wallets: synthetic ETH deposits in one tree; one `TransactAir<2, 3>` client proof per slot,
//!    as a wallet proves it (`seal-stark batch-prove`'s witness and prover): a mix of private
//!    transfers, relayed withdrawals and relayed transfers with a private fee note.
//! 2. Aggregator: each pinned layer circuit builds and proves its nodes in turn.
//!    The slots aggregate into one root proof (`seal-stark aggregate`'s path), shown live per layer.
//! 3. The root proof verified natively and by the flat EVM verifier (the Rust mirror of the
//!    Solidity root verifier); with `--key`, its key checked against the deployed verifier's.
//!
//! `--seed` fixes the wallets (keys, blinds, deposits) so runs are comparable; masks and salts
//! of every proof come from OS randomness either way. Writes the slot proofs (as `batch-prove`),
//! `root.calldata` and `batch.json` (as `aggregate`) under `--out`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Result, anyhow, bail};
use rand::SeedableRng;
use rand::rngs::StdRng;
use seal_agg::batch::{
    Aggregator, BatchParams, DIGEST_LIMBS, Layer, NODE_DIGEST, P100_BATCH, ProvedBatch, Stats,
};
use seal_agg::cfg::FriP;
use seal_agg::child::{Child, Transact};
use seal_agg::evm::RootKey;
use seal_client::codec::{digest_hex, hex, keccak};
use seal_client::memo::MEMO_BYTES;
use seal_client::notes::Position;
use seal_core::domains::BATCH_ACTION_HASH;
use seal_core::note::{Owner, Sk, pk, random_sk};
use seal_core::statement::TransactCtx;
use seal_core::transact::{TransactAir, WIDTH as TRANSACT_WIDTH};
use seal_core::tree::Tree;

use crate::args::Args;
use crate::batch::{
    DEFAULT_EXPIRY, KeyedNote, Slot, batch_json, configure_threads, params, root_calldata,
    statement_digest_bytes, witness, write_calldata, write_packed_slots, write_slot,
};
use crate::codec::write;
use crate::progress::{Machine, Peaks, ProcessMonitor, TreeMode, TreeView, thousands};

const USAGE: &str = "[--explain] [--slots N] [--count 1..N] [--seed N]
                      [--params p100|test] [--threads N] [--scratch DIR|off]
                      [--out DIR] [--key FILE]";

/// Chain id and pool address bound into every slot's ctx (Anvil's chain id; no chain is used).
const DEMO_CHAIN_ID: u64 = 31337;
const DEMO_POOL: [u8; 20] = [0x5e; 20];
/// The relayer of every relayed slot.
const RELAYER: [u8; 20] = [0xf0; 20];
/// Amounts are in milli-ETH (10^15 wei).
const MILLI: u128 = 1_000_000_000_000_000;
/// Deposit `i` holds `DEPOSIT_BASE + DEPOSIT_STEP * i` milli-ETH; slot 0 also spends an extra
/// deposit of `DEPOSIT_EXTRA`.
const DEPOSIT_BASE: u128 = 100;
const DEPOSIT_STEP: u128 = 25;
const DEPOSIT_EXTRA: u128 = 50;
/// The relayer's fee, public or as a private note, in milli-ETH.
const FEE: u128 = 1;
/// Default output directory (from `seal/`).
const OUT_DIR: &str = "../.local/hash-based/demo-batch";

/// What a slot does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// Private transfer to a payee, self-submitted: nothing public but nullifiers and
    /// commitments.
    Transfer,
    /// Withdrawal to a fresh address through the relayer, fee taken from `publicOut`.
    Withdraw,
    /// Private transfer through the relayer, paid by a private fee note (output 2).
    Relayed,
}

impl Kind {
    fn of(slot: usize) -> Self {
        [Kind::Transfer, Kind::Withdraw, Kind::Relayed][slot % 3]
    }

    fn name(self) -> &'static str {
        match self {
            Kind::Transfer => "transfer",
            Kind::Withdraw => "withdraw",
            Kind::Relayed => "relayed",
        }
    }
}

/// `x` milli-ETH as ETH.
fn eth(milli: u128) -> String {
    format!("{}.{:03} ETH", milli / 1000, milli % 1000)
}

/// The recipient address of slot `s`'s withdrawal.
fn recipient(s: usize) -> [u8; 20] {
    let mut a = [0u8; 20];
    a[18] = 0xe4;
    a[19] = s as u8;
    a
}

/// The wallets' randomness: seeded with `--seed` (comparable runs), else OS randomness. Never
/// for masks or salts.
fn wallet_rng(seed: Option<u64>) -> StdRng {
    match seed {
        Some(s) => StdRng::seed_from_u64(s),
        None => rand::make_rng(),
    }
}

/// The synthetic wallets: one owner and deposit per slot (slot 0 a second deposit), a payee and
/// the relayer's key, all deposits in one tree.
struct Wallets {
    notes: Vec<KeyedNote>,
    payee: Sk,
    relayer: Sk,
    tree: Tree,
}

fn wallets(slots: usize, rng: &mut StdRng) -> Wallets {
    let eth = Position {
        token: [0u8; 20],
        mode: 0,
    };
    let mut notes: Vec<KeyedNote> = (0..slots as u128)
        .map(|i| {
            let sk = random_sk(rng);
            KeyedNote::new(sk, eth, (DEPOSIT_BASE + DEPOSIT_STEP * i) * MILLI, rng)
        })
        .collect();
    let sk0 = notes[0].sk;
    notes.push(KeyedNote::new(sk0, eth, DEPOSIT_EXTRA * MILLI, rng));
    let mut tree = Tree::new();
    for k in &notes {
        tree.insert(k.note.commitment());
    }
    Wallets {
        notes,
        payee: random_sk(rng),
        relayer: random_sk(rng),
        tree,
    }
}

/// Slot `s` of the demo and its one-line description.
fn slot<'a>(w: &'a Wallets, s: usize, rng: &mut StdRng) -> (Slot<'a>, String) {
    let mut inputs = vec![(&w.notes[s], s as u32)];
    if s == 0 {
        let extra = w.notes.len() - 1;
        inputs.push((&w.notes[extra], extra as u32));
    }
    let total: u128 = inputs.iter().map(|(k, _)| k.note.shares).sum::<u128>() / MILLI;
    let half = total / 2;
    let ctx = |recipient: [u8; 20], relayer: [u8; 20], fee: u128| TransactCtx {
        chain_id: DEMO_CHAIN_ID,
        pool: DEMO_POOL,
        recipient,
        relayer,
        fee,
        action_hash: BATCH_ACTION_HASH,
        memo_hash: keccak(&[0x40 + s as u8; MEMO_BYTES]),
        hint: [0; 32],
        expiry: DEFAULT_EXPIRY.parse().expect("constant"),
    };
    let to = |sk: &Sk, rng: &mut StdRng| Owner::new(pk(sk), rng).pre();
    let ins = if inputs.len() == 2 {
        ", 2 notes in"
    } else {
        ""
    };
    let (pay, fee_note, public_out, c, what) = match Kind::of(s) {
        Kind::Transfer => (
            Some((to(&w.payee, rng), half * MILLI)),
            None,
            0,
            ctx([0; 20], [0; 20], 0),
            format!("{} to a payee{ins}", eth(half)),
        ),
        Kind::Withdraw => (
            None,
            None,
            half * MILLI,
            ctx(recipient(s), RELAYER, FEE * MILLI),
            format!("{} out, fee {} public{ins}", eth(half - FEE), eth(FEE)),
        ),
        Kind::Relayed => (
            Some((to(&w.payee, rng), half * MILLI)),
            Some((to(&w.relayer, rng), FEE * MILLI)),
            0,
            ctx([0; 20], RELAYER, 0),
            format!("{} to a payee, fee {} private{ins}", eth(half), eth(FEE)),
        ),
    };
    (
        Slot {
            inputs,
            pay,
            fee_note,
            public_out,
            ctx: c,
        },
        format!("{:<9} {what}", Kind::of(s).name()),
    )
}

/// Times of a run, in seconds.
#[derive(Default)]
struct Times {
    client: Vec<f64>,
    setup: f64,
    stats: Stats,
    verify: f64,
    evm: f64,
}

/// Seconds of an aggregation, setup excluded: every level, K, W and R.
fn aggregation_secs(s: &Stats) -> f64 {
    s.levels_s.iter().sum::<f64>() + s.digest_s + s.wrap_s + s.root_s
}

/// The demo's settings.
struct Demo {
    real: usize,
    slots: usize,
    mode: TreeMode,
    seed: Option<u64>,
    params: BatchParams,
    out: PathBuf,
    key: Option<String>,
}

/// An explicit capacity defaults to a full tree. The default demo also shows padding.
fn batch_size(a: &Args) -> Result<(usize, usize)> {
    let slots: usize = a.num("--slots", Some("16"))?;
    if slots < 2 || !slots.is_power_of_two() {
        bail!("--slots must be a power of two, at least 2");
    }
    if !a.has("--count") {
        return Ok((slots, if a.has("--slots") { slots } else { 8 }));
    }
    let Ok(real @ 1..) = a.num::<usize>("--count", None) else {
        bail!("--count needs a number from 1 to {slots}. Try --count {slots}.");
    };
    if real > slots {
        bail!(
            "--count {real} exceeds --slots {slots}. Choose 1 to {slots} wallets or increase --slots."
        );
    }
    Ok((slots, real))
}

/// `seal-stark demo-batch`.
pub fn demo_batch(a: &Args) -> Result<()> {
    if a.has("--help") || a.has("-h") {
        println!("seal-stark demo-batch {USAGE}");
        println!("  --explain  Show proof statements, hash functions and the batch digest.");
        println!("  --slots    Set capacity to a power of two, at least 2 (default 16).");
        println!("  --count    Set the wallet count (default 8, or all slots with --slots).");
        println!("\nTry a small batch with test parameters.");
        println!("  just demo-batch --params test --slots 4 --count 3 --explain");
        return Ok(());
    }
    configure_threads(a)?;
    let (slots, real) = batch_size(a)?;
    let _scratch = crate::scratch::for_batch(a)?;
    let d = Demo {
        real,
        slots,
        mode: if a.has("--explain") {
            TreeMode::Explain
        } else {
            TreeMode::Compact
        },
        seed: a.get("--seed").map(str::parse).transpose()?,
        params: params(a, slots)?,
        out: PathBuf::from(a.get("--out").unwrap_or(OUT_DIR)),
        key: a.get("--key").map(str::to_owned),
    };
    let start = Instant::now();
    let view = Arc::new(TreeView::new(slots, d.mode));
    let shown = Arc::clone(&view);
    let monitor = ProcessMonitor::start(move |p| shown.update_peaks(&p));
    let times = run(&d, &view)?;
    let peaks = monitor.finish();
    summary(&d, &times, start.elapsed().as_secs_f64(), &peaks);
    Ok(())
}

fn header(d: &Demo) {
    let air = TransactAir::<2, 3>::new();
    let depth = d.slots.trailing_zeros();
    let rounds = if depth == 1 { "round" } else { "rounds" };
    let p100 = d.params.inner.num_queries == P100_BATCH.inner.num_queries;
    println!(
        "seal-stark demo-batch: {} wallet proofs aggregated into one root proof",
        d.real
    );
    println!("\nMachine");
    Machine::detect().print();
    let f = |p: &FriP| {
        format!(
            "log blowup {}, {} queries, {}-bit query PoW",
            p.log_blowup, p.num_queries, p.query_pow_bits
        )
    };
    println!(
        "\nParameters ({})",
        if p100 {
            "P100_BATCH"
        } else {
            "TEST_BATCH, tests only"
        }
    );
    println!(
        "  Client   TransactAir<2, 3> ({} rows x {} columns), ZK; {}",
        air.layout.rows,
        TRANSACT_WIDTH,
        f(&d.params.inner)
    );
    println!(
        "  Slots    {} wallets + {} padding = {} capacity, {} public values each",
        d.real,
        d.slots - d.real,
        d.slots,
        Transact::SLOT_PV
    );
    println!(
        "  Layers   {depth} merge {rounds}, {} and Wrap (Poseidon, {})",
        d.mode.label(Layer::Digest),
        f(&d.params.outer)
    );
    println!("           Root (Keccak, {})", f(&d.params.root));
    if d.mode == TreeMode::Explain {
        println!("\nSTARK hashing");
        println!("  Merkle trees (including FRI) and the Fiat-Shamir transcript use");
        println!("  Poseidon1 through Wrap for efficient verification inside circuits.");
        println!("  Root switches both to Keccak-256. The EVM can check Merkle paths");
        println!("  and derive challenges with its native KECCAK256 opcode.");
    }
}

/// The ordered statement is independent of which hash the proof system uses.
fn tree_key(slots: usize) -> String {
    let pv = Transact::SLOT_PV;
    let bytes = slots * pv * 4;
    format!(
        "  Field    KoalaBear with a degree-5 extension
  PV       {pv} public field elements per slot
  H        Poseidon1-16 returns {NODE_DIGEST} field elements. ‖ means concatenation.
  Merge    Verify both child proofs. L and R are their ordered digests.
  B        All slots in order, including padding. {slots} × {pv} × 4 = {bytes} bytes.
           Each value is a little-endian 32-bit Montgomery word.
  Digest   Verify the last merge and recompute its root from the same PVs.
           D = Keccak256(B) becomes the public statement.
  Wrap     Verify Digest and its wide Keccak-f table. Root gets a narrow proof.
  Root     Verify Wrap and expose the same D as {DIGEST_LIMBS} little-endian 16-bit limbs."
    )
}

/// The client side and the aggregation; returns the times.
fn run(d: &Demo, view: &TreeView) -> Result<Times> {
    let p = d.params;
    let mut times = Times::default();
    header(d);

    // 1. Wallets.
    println!(
        "\nClient side ({} wallets, one proof each, in turn)",
        d.real
    );
    let mut rng = wallet_rng(d.seed);
    let w = wallets(d.real, &mut rng);
    println!(
        "  {} synthetic ETH deposits in one tree (depth 32), root {}",
        w.notes.len(),
        digest_hex(&w.tree.root())
    );
    let mut proofs = Vec::with_capacity(d.real);
    for s in 0..d.real {
        let (sl, what) = slot(&w, s, &mut rng);
        let wit = witness(&w.tree, &sl, &mut rng)?;
        let t = Instant::now();
        let c = Transact::prove_client(&p, &wit);
        let secs = t.elapsed().as_secs_f64();
        if !Transact::verify_client(&p, &c) {
            bail!("slot {s}: the client proof does not verify");
        }
        let bytes = c.to_bytes().len() as u64;
        println!(
            "  slot {s}  {what:<54} prove {secs:>6.2} s   proof {} bytes",
            thousands(bytes)
        );
        let file = d.out.join(format!("slot{s}.proof"));
        write_slot(&file.to_string_lossy(), &c, &sl.ctx)?;
        times.client.push(secs);
        proofs.push(c);
    }
    let client: f64 = times.client.iter().sum();
    println!(
        "  Average client prove time  {:.2} s  ({} proofs, each verified natively)",
        client / d.real as f64,
        d.real
    );

    // 2. Aggregation.
    println!("\nAggregation");
    if d.mode == TreeMode::Explain {
        println!("{}", tree_key(d.slots));
    }
    view.show_tree(d.real, client);
    let ProvedBatch {
        batch: b,
        stats,
        verifier,
    } = Aggregator::<Transact>::aggregate_once(
        p,
        d.slots,
        Transact::padding_proof(&p),
        &proofs,
        &mut |e| view.setup_event(e),
        &mut |e| view.event(e),
    )
    .map_err(|e| anyhow!("aggregate: {e:?}"))?;
    times.setup = stats.owners_s;
    let aggregation = aggregation_secs(&stats);
    times.stats = stats;
    view.finish(&format!("Root proved in {aggregation:.2} s"));

    // 3. Root proof.
    let t = Instant::now();
    b.verify::<Transact>(d.slots, &verifier)
        .map_err(|e| anyhow!("root does not verify: {e}"))?;
    times.verify = t.elapsed().as_secs_f64();
    let t = Instant::now();
    let (calldata, _) = root_calldata(
        RootKey::new(&verifier, &p.root),
        &b,
        d.key.as_deref(),
        (d.slots == 16).then_some(d.out.as_path()),
    )?;
    times.evm = t.elapsed().as_secs_f64();
    if d.slots == 16 {
        write_packed_slots(&d.out, &b, d.real)?;
    }
    let body = write_calldata(&d.out, &b, &calldata)?;
    write(
        d.out.join("batch.json"),
        batch_json(proofs.len(), &body, &times.stats),
    )?;
    let size = postcard::to_allocvec(&b.proof)?.len() as u64;
    println!("\nRoot proof");
    if d.mode == TreeMode::Explain {
        println!("  D = {}", hex(&statement_digest_bytes(&b)));
    }
    println!("  Prove        {aggregation:.2} s  (first merge through root, setup excluded)");
    println!(
        "  Size         {} bytes (postcard); root calldata {} bytes",
        thousands(size),
        thousands(calldata.len() as u64)
    );
    println!(
        "  Verify       {:.3} s native (root proof, digest = keccak-256 of the slot values)",
        times.verify
    );
    println!(
        "               {:.3} s flat EVM verifier (Rust mirror of the Solidity verifier)",
        times.evm
    );
    if let Some(k) = &d.key {
        println!("  Root key     matches {k}");
    }
    println!("  Wrote        {}", d.out.display());
    Ok(times)
}

/// The closing blocks: wall time, average time per proof, the on-chain reference and the process
/// peaks.
fn summary(d: &Demo, t: &Times, total: f64, peaks: &Peaks) {
    let client: f64 = t.client.iter().sum();
    let s = &t.stats;
    let levels: Vec<String> = s
        .levels_s
        .iter()
        .enumerate()
        .map(|(k, x)| format!("{} {x:.2} s", d.mode.label(Layer::Level(k + 1))))
        .collect();
    let aggregation = aggregation_secs(s);
    println!("\nWall time");
    println!(
        "  Setup        {:>7.2} s  (layer circuits and padding tower)",
        t.setup
    );
    println!(
        "  Client       {client:>7.2} s  ({} proofs, one after another)",
        t.client.len()
    );
    println!("  Aggregation  {aggregation:>7.2} s");
    println!("    {}", levels.join(" · "));
    println!(
        "    {} {:.2} s · Wrap {:.2} s · Root {:.2} s",
        d.mode.label(Layer::Digest),
        s.digest_s,
        s.wrap_s,
        s.root_s
    );
    println!(
        "  Verify       {:>7.2} s  (native and flat EVM verifier)",
        t.verify + t.evm
    );
    println!("  Total        {total:>7.2} s");
    let agg_proofs = s.aggregations + 3;
    println!("\nAverage time per proof");
    println!(
        "  Client       {:>7.2} s  ({} proofs)",
        client / t.client.len() as f64,
        t.client.len()
    );
    println!(
        "  Aggregation  {:>7.2} s  ({agg_proofs} proofs, {} from merging pairs)",
        aggregation / agg_proofs as f64,
        s.aggregations
    );
    if d.slots == 16 && d.params.inner.num_queries == P100_BATCH.inner.num_queries {
        println!(
            "\nSettlement reference: 16 ETH withdrawals, four transactions (separate local Geth replay)"
        );
        println!("  Mainnet rules   20,422,788 total gas; largest transaction 10,884,865");
        println!("  Sepolia rules   31,807,860 total gas; largest transaction 12,565,363");
    }
    peaks.print();
}

#[cfg(test)]
mod tests {
    use super::*;
    use seal_agg::batch::TEST_BATCH;

    #[test]
    fn tree_key_counts_all_slots_in_the_statement() {
        let key = tree_key(16);
        assert!(key.contains("16 × 76 × 4 = 4864 bytes"));
        assert!(tree_key(4).contains("4 × 76 × 4 = 1216 bytes"));
        assert!(key.lines().all(|line| line.chars().count() < 80));
    }

    #[test]
    fn count_defaults_and_errors_use_the_selected_capacity() {
        let size = |args: &str| {
            batch_size(&Args::new(
                args.split_whitespace().map(str::to_owned).collect(),
            ))
        };
        assert_eq!(size("").unwrap(), (16, 8));
        assert_eq!(size("--slots 4").unwrap(), (4, 4));
        assert_eq!(size("--slots 4 --count 3").unwrap(), (4, 3));
        // The shell wrapper appends --out even if the user left --count without a value.
        for args in ["--count", "--count --out dir", "--count 0", "--count 8"] {
            let err = size(&format!("--slots 4 {args}")).unwrap_err().to_string();
            assert!(err.contains("1 to 4") && !err.contains("--out"), "{err}");
        }
    }

    /// Every kind of slot proves and verifies (client side, small parameters).
    #[test]
    fn every_kind_of_slot_proves() {
        let mut rng = wallet_rng(Some(1));
        let w = wallets(4, &mut rng);
        let kinds: Vec<Kind> = (0..4).map(Kind::of).collect();
        assert_eq!(
            kinds,
            [
                Kind::Transfer,
                Kind::Withdraw,
                Kind::Relayed,
                Kind::Transfer
            ]
        );
        for s in 0..4 {
            let (sl, what) = slot(&w, s, &mut rng);
            assert!(what.starts_with(Kind::of(s).name()));
            let wit = witness(&w.tree, &sl, &mut rng).unwrap();
            let c = Transact::prove_client(&TEST_BATCH, &wit);
            assert!(Transact::verify_client(&TEST_BATCH, &c), "slot {s}");
        }
    }

    /// The whole demo under TEST_BATCH with 4 slots: proofs, aggregation, verification, files.
    #[test]
    fn the_demo_runs_end_to_end_under_test_parameters() {
        let out = std::env::temp_dir().join(format!("seal-demo-batch-{}", std::process::id()));
        let d = Demo {
            real: 3,
            slots: 4,
            mode: TreeMode::Explain,
            seed: Some(2),
            params: TEST_BATCH,
            out: out.clone(),
            key: None,
        };
        let view = TreeView::new(d.slots, d.mode);
        let t = run(&d, &view).unwrap();
        assert_eq!(t.client.len(), 3);
        assert_eq!(t.stats.aggregations, 3);
        assert!(out.join("root.calldata").exists() && out.join("batch.json").exists());
        assert!(out.join("slot2.proof.json").exists());
        let _ = std::fs::remove_dir_all(out);
    }
}
