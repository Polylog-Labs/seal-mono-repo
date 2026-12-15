//! Cross-check the complete 64-byte BLAKE3 operation and the two proof statements.
use p3_air::{Air, AirBuilder, BaseAir, DebugConstraintBuilder, check_all_constraints};
use p3_field::PrimeCharacteristicRing;
use p3_matrix::dense::RowMajorMatrix;
use rand::{RngExt, SeedableRng, rngs::StdRng};
use seal_air::{constraints::blake3 as hash, trace::blake3::*};
use seal_core::{
    F,
    config::P100T,
    demo,
    hash::{digest_word, from_bytes},
    trace::{consolidate, transact},
};

fn check<A: for<'a> Air<DebugConstraintBuilder<'a, F>>>(air: &A, m: &RowMajorMatrix<F>, pv: &[F]) {
    let report = check_all_constraints(air, m, pv, Some(8));
    assert!(report.failures.is_empty(), "{:?}", report.failures);
}
struct HashAir;
impl BaseAir<F> for HashAir {
    fn width(&self) -> usize {
        WIDTH
    }
    fn num_periodic_columns(&self) -> usize {
        SELECTORS
    }
    fn periodic_columns(&self) -> std::borrow::Cow<'_, [Vec<F>]> {
        std::borrow::Cow::Owned(expand(vec![]))
    }
}
impl<AB: AirBuilder<F = F>> Air<AB> for HashAir {
    fn eval(&self, builder: &mut AB) {
        hash::enforce(builder, 0)
    }
}
#[test]
fn exact_digest_and_round_trace() {
    let mut rng = StdRng::seed_from_u64(84);
    let mut trace = vec![F::ZERO; STEPS * WIDTH * 64];
    for (i, rows) in trace.chunks_exact_mut(WIDTH * STEPS).enumerate() {
        let bytes: [u8; 64] = match i {
            0 => [0; 64],
            1 => [u8::MAX; 64],
            2 => core::array::from_fn(|j| j as u8),
            _ => rng.random(),
        };
        let lo = from_bytes(bytes[..32].try_into().unwrap());
        let hi = from_bytes(bytes[32..].try_into().unwrap());
        let mut msg = [F::ZERO; LIMBS];
        msg[..16].copy_from_slice(&lo);
        msg[16..].copy_from_slice(&hi);
        write_block(rows, WIDTH, &msg, &[F::ZERO; 16], &[]);
        let digest = output(&rows[(STEPS - 1) * WIDTH..]);
        assert_eq!(&digest_word(&digest), blake3::hash(&bytes).as_bytes());
    }
    check(&HashAir, &RowMajorMatrix::new(trace, WIDTH), &[]);
}
#[test]
fn transfers_withdrawals_and_consolidations() {
    let mut rng = StdRng::seed_from_u64(99);
    let t = demo::transact_demo(&mut rng);
    let a = seal_air::transact::TransactAir::<2, 3>::new();
    let p = P100T.security_of(&a, a.layout.rows);
    println!(
        "transact rows={} width={} public={} params={p:?}",
        a.layout.rows,
        a.width(),
        a.num_public_values()
    );
    for w in [t.transfer, t.withdraw] {
        check(
            &a,
            &transact::generate_trace(&a, &w, 0),
            &transact::public_values(&w),
        );
    }
    let c = demo::consolidate_demo(&mut rng);
    let a = seal_air::consolidate::ConsolidateAir::<8, 1>::new();
    let p = P100T.security_of(&a, a.layout.rows);
    println!(
        "consolidate rows={} width={} public={} params={p:?}",
        a.layout.rows,
        a.width(),
        a.num_public_values()
    );
    for w in [c.eight, c.three] {
        check(
            &a,
            &consolidate::generate_trace(&a, &w, 0),
            &consolidate::public_values(&w),
        );
    }
}
