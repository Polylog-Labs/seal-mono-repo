//! Batch-path measurements (docs/SPEC.md §B): `batch-bench --n N [--slots 8]
//! [--params p100|test]`. Proves N client proofs (OS randomness), builds the pinned owners and
//! the padding tower, aggregates, verifies the root and prints shapes and proven-bit estimates.
//! Run under `/usr/bin/time -l` for peak memory; the process RSS is also sampled, and its
//! maximum while K proves is printed.
//!
//! Clients are padding-shaped transact proofs (both inputs disabled) with distinct random
//! values: the statement size and the client shape are the real ones, the values are dummies.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use seal_agg::batch::{Aggregator, BatchParams, SLOTS, TEST_BATCH, p100_for_slots};
use seal_agg::child::{Child, Transact};
use seal_agg::evm::{RootKey, Verifier, encode_root};
use seal_agg::shape::{self, Table};
use seal_core::soundness::Transcript;
use seal_core::transact::TransactAir;

fn arg<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}

/// The rigorous bound of docs/SOUNDNESS.md, its binding terms and m.
fn rigorous(p: &seal_agg::cfg::FriP, tabs: &[Table], transcript: Transcript) -> String {
    let b = shape::rigorous_bits(p, tabs, transcript);
    let fold = b.folding.iter().copied().fold(f64::INFINITY, f64::min);
    format!(
        "{:.2} [m {}, batching {:.2}, query {:.2}, folding {:.1}, ALI {:.1}, DEEP {:.1}, LogUp {:.1}]",
        b.bits, b.m, b.batching, b.query, fold, b.ali, b.deep, b.logup
    )
}

fn print_tables(tabs: &[Table]) {
    println!(
        "    {:<8} {:>5} {:>5} {:>5} {:>5} {:>6} {:>7} {:>8} {:>8}",
        "table", "log h", "main", "prep", "perm", "q-chk", "lookups", "constr", "ops(w)"
    );
    for t in tabs {
        println!(
            "    {:<8} {:>5} {:>5} {:>5} {:>5} {:>6} {:>7} {:>8} {:>8}",
            t.name,
            t.degree_bits,
            t.main,
            t.prep,
            t.perm,
            t.quotient_chunks,
            t.lookups,
            t.ops.constraints,
            t.ops.weight()
        );
    }
}

/// Resident set size of this process (bytes), from `ps`.
fn rss() -> Option<u64> {
    let out = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .ok()?;
    String::from_utf8(out.stdout)
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
        .map(|kb| kb * 1024)
}

/// Samples the RSS every 100 ms until stopped.
struct Sampler {
    samples: Arc<Mutex<Vec<(Instant, u64)>>>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Sampler {
    fn start() -> Self {
        let samples = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (s, st) = (samples.clone(), stop.clone());
        let handle = std::thread::spawn(move || {
            while !st.load(Ordering::Relaxed) {
                if let Some(r) = rss() {
                    s.lock().unwrap().push((Instant::now(), r));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
        Self {
            samples,
            stop,
            handle: Some(handle),
        }
    }
    fn max_between(&self, a: Instant, b: Instant) -> u64 {
        self.samples
            .lock()
            .unwrap()
            .iter()
            .filter(|(t, _)| *t >= a && *t <= b)
            .map(|(_, r)| *r)
            .max()
            .unwrap_or(0)
    }
    fn max(&self) -> u64 {
        self.samples
            .lock()
            .unwrap()
            .iter()
            .map(|(_, r)| *r)
            .max()
            .unwrap_or(0)
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn gb(b: u64) -> f64 {
    b as f64 / (1u64 << 30) as f64
}

fn run(p: BatchParams, n: usize, slots: usize) {
    type C = Transact;
    let name = "transact";
    let ops = shape::air_ops(&TransactAir::<2, 3>::new());
    let sampler = Sampler::start();
    let t = Instant::now();
    let clients: Vec<_> = (0..n).map(|_| C::padding_proof(&p)).collect();
    let client_s = t.elapsed().as_secs_f64();
    assert!(clients.iter().all(|c| C::verify_client(&p, c)));
    println!(
        "clients ({name}, {} public values): {n} proofs in {client_s:.2}s ({:.2}s each), {} bytes each",
        C::SLOT_PV,
        client_s / n as f64,
        clients[0].to_bytes().len()
    );

    let t = Instant::now();
    let pad = C::padding_proof(&p);
    let pad_s = t.elapsed().as_secs_f64();
    let mut agg = Aggregator::<C>::new(p, slots, pad).expect("owners");
    println!(
        "setup: padding proof {pad_s:.2}s, owners + padding tower {:.2}s, max RSS so far {:.1} GB",
        agg.setup_s,
        gb(sampler.max())
    );

    let t0 = Instant::now();
    let (b, stats) = agg.aggregate(&clients).expect("aggregate");
    let agg_s = t0.elapsed().as_secs_f64();
    let k0 = t0 + Duration::from_secs_f64(stats.levels_s.iter().sum::<f64>());
    let k1 = k0 + Duration::from_secs_f64(stats.digest_s);
    let r0 = k1 + Duration::from_secs_f64(stats.wrap_s);
    let t = Instant::now();
    agg.verify(&b).expect("root verifies");
    println!(
        "aggregate: {agg_s:.2}s ({} 2->1 proofs, levels {:?}s, K {:.2}s, W {:.2}s, R {:.2}s); native verify {:.3}s",
        stats.aggregations,
        stats
            .levels_s
            .iter()
            .map(|x| (x * 100.0).round() / 100.0)
            .collect::<Vec<_>>(),
        stats.digest_s,
        stats.wrap_s,
        stats.root_s,
        t.elapsed().as_secs_f64()
    );
    println!(
        "RSS (sampled every 100 ms): max while K proves {:.1} GB, while R proves {:.1} GB, process max {:.1} GB",
        gb(sampler.max_between(k0, k1)),
        gb(sampler.max_between(r0, Instant::now())),
        gb(sampler.max())
    );
    assert_eq!(b.slots.len(), slots * C::SLOT_PV);

    let (inner_tab, _) = shape::client_table(&clients[0].proof, name, ops);
    println!(
        "inner: log h {}, main {}, layer soundness estimate ~{} bits",
        inner_tab.degree_bits,
        inner_tab.main,
        shape::proven_bits(&p.inner, std::slice::from_ref(&inner_tab), 3)
    );
    for (name, tabs, bytes) in agg.layer_tables() {
        println!(
            "{name}: {bytes} bytes, layer soundness estimate ~{} bits, {} (docs/SOUNDNESS.md)",
            shape::proven_bits(&p.outer, &tabs, 3),
            rigorous(&p.outer, &tabs, Transcript::Poseidon1)
        );
        print_tables(&tabs);
    }
    let bytes = postcard::to_allocvec(&b.proof).unwrap().len();
    let tabs = shape::tables(&b.proof, &agg.root_verifier());
    println!(
        "root: {bytes} bytes (postcard), {} tables, layer soundness estimate ~{} bits, {} (docs/SOUNDNESS.md)",
        tabs.len(),
        shape::proven_bits(&p.root, &tabs, 3),
        rigorous(&p.root, &tabs, Transcript::Keccak)
    );
    print_tables(&tabs);
    let q: usize = tabs.iter().map(Table::query_cols).sum();
    let o: usize = tabs.iter().map(Table::ood_cols).sum();
    println!(
        "  root: query cols {q}, ood cols {o}, ops(w) {}",
        tabs.iter().map(|t| t.ops.weight()).sum::<usize>()
    );

    // The EVM side: the root key and calldata, checked by the flat root verifier.
    let key = RootKey::new(&agg.root_verifier(), &p.root);
    let calldata = encode_root(&key, &b.proof);
    Verifier::new(RootKey::from_bytes(&key.to_bytes()).unwrap())
        .verify(&calldata, &b.digest)
        .expect("flat root verifier");
    println!(
        "root key: log max height {}, calldata {} bytes; flat EVM verifier accepts",
        key.log_max_height(),
        calldata.len()
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let n: usize = arg(&args, "--n").map_or(SLOTS, |v| v.parse().unwrap());
    let slots: usize = arg(&args, "--slots").map_or(SLOTS, |v| v.parse().unwrap());
    let p = match arg(&args, "--params").unwrap_or("p100") {
        "p100" => p100_for_slots(slots),
        "test" => TEST_BATCH,
        x => panic!("unknown params {x}"),
    };
    println!("params: {p:?}");
    run(p, n, slots);
}
