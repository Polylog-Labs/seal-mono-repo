//! `RecAir`: a child AIR (`TransactAir`) for the recursive verifier, working around an
//! upstream bug.
//!
//! Plonky3-recursion @ 3a69ba6, `recursion/src/traits/air.rs`, blanket `RecursiveAir` impl:
//! `declares_interactions` evaluates the AIR with an `AirLayout` that omits
//! `num_periodic_columns`, so an AIR that reads its periodic columns (TransactAir does) panics
//! with an out-of-bounds index during input preflight. Every other method sets the field.
//! `RecAir` delegates every method to the AIR's blanket impl except that one, which
//! evaluates with the full layout. The constraints are unchanged.

use std::borrow::Cow;

use p3_air::symbolic::AirLayout;
use p3_air::{Air, BaseAir};
use p3_circuit::CircuitBuilder;
use p3_circuit::symbolic::ColumnsTargets;
use p3_lookup::Lookup;
use p3_lookup::logup::LogUpGadget;
use p3_lookup::symbolic::InteractionSymbolicBuilder;
use p3_recursion::traits::LookupMetadata;
use p3_recursion::types::RecursiveLagrangeSelectors;
use p3_recursion::{RecursiveAir, Target};

use crate::cfg::{EF, F};

/// The bound of upstream's blanket `RecursiveAir` impl, which `RecAir` delegates to.
pub trait ChildAir: Air<InteractionSymbolicBuilder<F, EF>> + 'static {}
impl<A: Air<InteractionSymbolicBuilder<F, EF>> + 'static> ChildAir for A {}

pub struct RecAir<A>(pub A);

type Inner = dyn RecursiveAir<F, EF, LogUpGadget>;

impl<A: ChildAir> RecursiveAir<F, EF, LogUpGadget> for RecAir<A> {
    fn expected_public_input_count(&self) -> Option<usize> {
        (&self.0 as &Inner).expected_public_input_count()
    }
    fn width(&self) -> usize {
        (&self.0 as &Inner).width()
    }
    fn num_periodic_columns(&self) -> usize {
        (&self.0 as &Inner).num_periodic_columns()
    }
    fn periodic_columns(&self) -> Cow<'_, [Vec<F>]> {
        (&self.0 as &Inner).periodic_columns()
    }
    fn eval_folded_circuit(
        &self,
        builder: &mut CircuitBuilder<EF>,
        sels: &RecursiveLagrangeSelectors,
        alpha: &Target,
        lookup_metadata: &LookupMetadata<'_, F>,
        columns: ColumnsTargets<'_>,
        lookup_gadget: &LogUpGadget,
    ) -> Target {
        (&self.0 as &Inner).eval_folded_circuit(
            builder,
            sels,
            alpha,
            lookup_metadata,
            columns,
            lookup_gadget,
        )
    }
    fn get_log_num_quotient_chunks(
        &self,
        preprocessed_width: usize,
        trace_len: usize,
        contexts: &[Lookup<F>],
        is_zk: usize,
        lookup_gadget: &LogUpGadget,
    ) -> usize {
        (&self.0 as &Inner).get_log_num_quotient_chunks(
            preprocessed_width,
            trace_len,
            contexts,
            is_zk,
            lookup_gadget,
        )
    }
    fn declares_interactions(&self, preprocessed_width: usize) -> bool {
        let layout = AirLayout {
            preprocessed_width,
            main_width: BaseAir::<F>::width(&self.0),
            num_public_values: BaseAir::<F>::num_public_values(&self.0),
            num_periodic_columns: BaseAir::<F>::num_periodic_columns(&self.0),
            ..Default::default()
        };
        let mut b = InteractionSymbolicBuilder::<F, EF>::new(layout);
        self.0.eval(&mut b);
        !b.global_interactions().is_empty() || !b.local_interactions().is_empty()
    }
    fn opens_trace_next(&self) -> bool {
        (&self.0 as &Inner).opens_trace_next()
    }
    fn opens_preprocessed_next(&self) -> bool {
        (&self.0 as &Inner).opens_preprocessed_next()
    }
}
