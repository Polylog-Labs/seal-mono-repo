//! Test helpers: tiny AIRs around one constraint module, symbolic counts and degrees, and a
//! non-panicking constraint check.

use alloc::vec::Vec;

use p3_air::{
    Air, AirLayout, BaseAir, DebugConstraintBuilder, SymbolicAirBuilder, check_all_constraints,
    get_symbolic_constraints,
};
use p3_matrix::dense::RowMajorMatrix;

use crate::F;

/// `(count, max degree multiple)` of an AIR's constraints.
pub fn shape<A>(air: &A) -> (usize, usize)
where
    A: BaseAir<F> + Air<SymbolicAirBuilder<F>>,
{
    let cs = get_symbolic_constraints::<F, A>(air, AirLayout::from_air(air));
    (
        cs.len(),
        cs.iter().map(|c| c.degree_multiple()).max().unwrap_or(0),
    )
}

/// Indices (in emission order) of the constraints the trace violates, over all rows.
pub fn failures<A>(air: &A, trace: &RowMajorMatrix<F>, pv: &[F]) -> Vec<usize>
where
    A: for<'a> Air<DebugConstraintBuilder<'a, F>>,
{
    let mut v: Vec<usize> = check_all_constraints(air, trace, pv, None)
        .failures
        .iter()
        .map(|f| f.constraint)
        .collect();
    v.sort_unstable();
    v.dedup();
    v
}

/// A test AIR: `test_air!(Name, width, public, periodic_expr, |builder| { ... })`.
macro_rules! test_air {
    ($name:ident, $width:expr, $public:expr, $periodic:expr, |$b:ident| $body:block) => {
        struct $name;
        impl p3_air::BaseAir<$crate::F> for $name {
            fn width(&self) -> usize {
                $width
            }
            fn num_public_values(&self) -> usize {
                $public
            }
            fn num_periodic_columns(&self) -> usize {
                let p: alloc::vec::Vec<alloc::vec::Vec<$crate::F>> = $periodic;
                p.len()
            }
            fn periodic_columns(&self) -> alloc::borrow::Cow<'_, [alloc::vec::Vec<$crate::F>]> {
                alloc::borrow::Cow::Owned($periodic)
            }
        }
        impl<AB: p3_air::AirBuilder<F = $crate::F>> p3_air::Air<AB> for $name {
            fn eval(&self, $b: &mut AB) $body
        }
    };
}
pub(crate) use test_air;
