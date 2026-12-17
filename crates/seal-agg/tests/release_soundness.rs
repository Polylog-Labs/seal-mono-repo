//! Compare the published numbers with the release AIRs and keys. Keep this outside
//! the sources pinned by the browser prover. See docs/hash-based/SOUNDNESS.md §5.
use seal_agg::batch::{Aggregator, P100_BATCH, p100_for_slots};
use seal_agg::child::{Child, Transact};
use seal_agg::evm::RootKey;
use seal_agg::shape::{key_tables, rigorous_bits};
use seal_core::config::{P100, P100T, Profile};
use seal_core::consolidate::{self, ConsolidateAir};
use seal_core::soundness::{Bound, Count, Fri, Transcript, bound, client_table};
use seal_core::transact::{self, TransactAir};
use sha3::{Digest, Keccak256};

const SPEC: &str = include_str!("../../../docs/hash-based/SPEC.md");
const DETAIL: &str = include_str!("../../../docs/hash-based/SOUNDNESS.md");

fn row(doc: &str, name: &str) -> Vec<String> {
    let key = format!("| {name} |");
    let mut rows = doc.lines().filter_map(|s| s.strip_prefix(&key));
    let value = rows.next().unwrap_or_else(|| panic!("missing row {name}"));
    assert!(rows.next().is_none(), "ambiguous row {name}");
    value
        .trim_end_matches('|')
        .split('|')
        .map(|s| s.trim().replace("**", ""))
        .collect()
}

fn client(p: Profile, consolidation: bool, count: Count) -> Bound {
    let table = if consolidation {
        let air = ConsolidateAir::<8, 1>::new();
        client_table(
            "consolidate",
            &p,
            &air,
            air.layout.rows,
            consolidate::QUOTIENT_CHUNKS,
        )
    } else {
        let air = TransactAir::<2, 3>::new();
        client_table(
            "transact",
            &p,
            &air,
            air.layout.rows,
            transact::QUOTIENT_CHUNKS,
        )
    };
    let tr = if p == P100T {
        Transcript::Keccak
    } else {
        Transcript::Poseidon1
    };
    bound(&Fri::of(&p, tr), &[table], 0, count)
}

fn inner() -> Profile {
    let p = P100_BATCH.inner;
    Profile {
        name: "P100_BATCH inner",
        log_blowup: p.log_blowup,
        num_queries: p.num_queries,
        max_log_arity: p.max_log_arity,
        log_final_poly_len: p.log_final_poly_len,
        commit_pow_bits: p.commit_pow_bits,
        query_pow_bits: p.query_pow_bits,
        batch_pow_bits: 0,
    }
}

#[test]
fn client_profiles() {
    for (column, (p, circuit)) in [
        (P100T, "Transact"),
        (P100T, "Consolidation"),
        (P100, "Transact"),
        (P100, "Consolidation"),
        (inner(), "Transact"),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(p.max_log_arity, 3);
        assert_eq!(p.log_final_poly_len, 0);
        assert_eq!(p.commit_pow_bits, 0);
        assert_eq!(p.batch_pow_bits, 0);
        let name = format!("{circuit} {}", p.name);
        let b = client(p, circuit == "Consolidation", Count::Dkt26);
        let old = client(p, circuit == "Consolidation", Count::Bchks25);
        eprintln!("{name} DKT26 {b:?}\n{name} BCHKS25 {old:?}");
        assert_eq!(
            row(SPEC, &name),
            [
                p.log_blowup.to_string(),
                p.num_queries.to_string(),
                p.query_pow_bits.to_string(),
                format!("{:.2}", b.query),
                format!("{:.2}", b.bits),
                format!("{:.2}", b.sum_bits),
                format!("{:.2}", old.bits)
            ],
            "{name}"
        );
        let fold = b.folding.iter().copied().fold(f64::INFINITY, f64::min);
        for (term, value) in [
            ("ALI", format!("{:.1}", b.ali)),
            ("DEEP", format!("{:.1}", b.deep)),
            ("Batching", format!("{:.2}", b.batching)),
            ("Folding (weakest round)", format!("{fold:.1}")),
            ("Query + PoW", format!("{:.2}", b.query)),
            ("**Bound (smallest)**", format!("{:.2}", b.bits)),
            ("Sum of all terms", format!("{:.2}", b.sum_bits)),
            (
                "With BCHKS25's count instead",
                format!("{:.2} (m = {})", old.bits, old.m),
            ),
        ] {
            assert_eq!(row(DETAIL, term)[column], value, "{term} for {name}");
        }
    }
}

/// The additive-column proof in RootLookupRows covers every interaction
/// in the 16-slot key. Check the descriptors before conversion to the EVM
/// program. Only the five payload lanes can depend on a variable trace.
fn check_root_bus(aggregator: &Aggregator<Transact>, key: &RootKey) {
    use p3_air::symbolic::{BaseEntry, BaseLeaf, SymbolicExpr};
    use p3_lookup::Kind;
    use seal_agg::cfg::F;

    fn fixed(term: &SymbolicExpr<BaseLeaf<F>>, width: usize) {
        let SymbolicExpr::Leaf(BaseLeaf::Variable(v)) = term else {
            panic!("expected a preprocessed column")
        };
        assert!(matches!(v.entry, BaseEntry::Preprocessed { offset: 0 }));
        assert!(v.index < width);
    }

    assert_eq!((key.num_buses, key.max_message_width), (1, 6));
    let verifier = aggregator.root_verifier();
    let lookups = &verifier.common_data().lookups;
    assert_eq!(lookups.len(), key.tables.len());
    let mut counts = Vec::new();
    let mut locations = 0;
    for (table, columns) in key.tables.iter().zip(lookups) {
        assert_eq!(table.buses, vec![0; columns.len()]);
        let mut terms = 0;
        for (index, column) in columns.iter().enumerate() {
            assert_eq!(column.column, index);
            assert!(matches!(&column.kind, Kind::Global(name) if name == "WitnessChecks"));
            assert!(column.flags.is_none(), "expected additive columns");
            assert_eq!(column.elements.len(), column.multiplicities.len());
            assert!(matches!(column.elements.len(), 1 | 2));
            for (fields, weight) in column.elements.iter().zip(&column.multiplicities) {
                assert_eq!(fields.len(), 6);
                fixed(&fields[0], table.prep);
                match weight {
                    SymbolicExpr::Neg { x, .. } => fixed(x, table.prep),
                    SymbolicExpr::Mul { x, y, .. } => {
                        fixed(x, table.prep);
                        fixed(y, table.prep);
                    }
                    x => fixed(x, table.prep),
                }
                terms += 1usize;
            }
        }
        counts.push((columns.len(), terms));
        locations += terms << table.log_n;
    }
    assert_eq!(
        counts,
        [(1, 1), (1, 1), (5, 10), (13, 17), (6, 6), (16, 16)]
    );
    assert_eq!(locations, 960_656);
}

#[test]
#[ignore = "rebuilds both production padding towers"]
fn settlement_profiles() {
    let c = client(inner(), false, Count::Dkt26);
    for (slots, bytes) in [
        (
            8usize,
            include_bytes!("../testdata/batch8/root.key").as_slice(),
        ),
        (
            16,
            include_bytes!(
                "../../../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key"
            )
            .as_slice(),
        ),
    ] {
        let p = p100_for_slots(slots);
        let agg = Aggregator::<Transact>::new(p, slots, Transact::padding_proof(&p)).unwrap();
        let key = RootKey::new(&agg.root_verifier(), &p.root);
        assert!(key.to_bytes() == bytes, "{slots}-slot key changed");
        if slots == 16 {
            check_root_bus(&agg, &key);
        }
        let root = rigorous_bits(&key.fri, &key_tables(&key), Transcript::Keccak);
        let mut error = slots as f64 * (-c.sum_bits).exp2() + (-root.sum_bits).exp2();
        let check = |layer: &str, queries: usize, b: &Bound| {
            eprintln!("{slots} slots {layer} {b:?}");
            let section = SPEC
                .split_once("### A.7 Security")
                .unwrap()
                .1
                .split_once("### A.8")
                .unwrap()
                .0;
            let cells = row(section, layer);
            if layer != "Client (§A.1)" {
                let detail = DETAIL.split_once("### 8.3 Recursive layers").unwrap().1;
                let key = match layer {
                    "L2–L4" => "L2, L3, L4".to_owned(),
                    "K" => format!("K ({slots} slots)"),
                    "R (root)" => format!("R ({slots} slots, keccak)"),
                    other => other.to_owned(),
                };
                let fold = b.folding.iter().copied().fold(f64::INFINITY, f64::min);
                assert_eq!(
                    row(detail, &key),
                    [
                        format!("{:.2}", b.bits),
                        format!("{:.2}", b.sum_bits),
                        b.m.to_string(),
                        format!("{:.2}", b.batching),
                        format!("{:.2}", b.query),
                        format!("{fold:.1}"),
                        format!("{:.1}", b.ali),
                        format!("{:.1}", b.deep),
                        format!("{:.1}", b.logup),
                    ],
                    "{slots} slots {layer} in SOUNDNESS"
                );
            }
            let expected_queries = if layer == "R (root)" {
                let (small, large) = cells[0].split_once(" / ").unwrap();
                if slots == 8 { small } else { large }
            } else {
                &cells[0]
            };
            assert_eq!(expected_queries, queries.to_string());
            assert_eq!(
                cells[if slots == 8 { 1 } else { 2 }],
                format!("{:.2} / {:.2}", b.bits, b.sum_bits),
                "{slots} slots {layer}"
            );
        };
        check("Client (§A.1)", p.inner.num_queries, &c);
        check("R (root)", p.root.num_queries, &root);
        let layers = agg.layer_tables();
        let depth = slots.ilog2();
        assert_eq!(layers.len(), depth as usize + 2);
        let counts = (1..=depth)
            .map(|k| (format!("L{k}"), slots >> k))
            .chain([("K".to_owned(), 1), ("W".to_owned(), 1)]);
        for ((layer, tables, _), (expected, copies)) in layers.into_iter().zip(counts) {
            assert_eq!(layer, expected);
            let b = rigorous_bits(&p.outer, &tables, Transcript::Poseidon1);
            check(
                match layer.as_str() {
                    "L2" | "L3" | "L4" => "L2–L4",
                    other => other,
                },
                p.outer.num_queries,
                &b,
            );
            error += copies as f64 * (-b.sum_bits).exp2();
        }
        let bits = -error.log2();
        eprintln!("{slots} slots whole tree {bits:?}");
        assert!(bits >= 100.);
        let value = format!("{bits:.4}");
        assert_eq!(
            row(SPEC, "Whole tree (conditional)")[if slots == 8 { 1 } else { 2 }],
            value
        );
        let keys = DETAIL.split_once("### 8.4 Settlement keys").unwrap().1;
        assert_eq!(
            row(keys, &slots.to_string()),
            [value, format!("`{:x}`", Keccak256::digest(bytes))]
        );
    }
}
