//! Layer plumbing that the high-level API keeps private: run a verifier circuit to traces
//! (optionally with one private input corrupted), and prepare a prover for an output config
//! that is not a `FriRecursionConfig` (the keccak final layer).

use crate::blake3_table::CompressionTable;
use crate::serialize::SerializeTable;
use p3_circuit::{Circuit, CircuitRunner, Traces};
use p3_circuit_prover::batch_stark_prover::{
    AirVariant, Blake3CompressPreprocessor, RecomposeAirBuilder, RecomposeProver,
    recompose_preprocessor,
};
use p3_circuit_prover::common::{NpoAirBuilder, NpoPreprocessor};
use p3_circuit_prover::{BatchStarkProver, ConstraintProfile, PreparedCircuitProver};
use p3_field::PrimeCharacteristicRing;
use p3_recursion::ProveNextLayerParams;

use crate::cfg::{EF, F, KeccakStark, OuterCfg};

/// Public and private input vectors of one verified input, as `prove_next_layer` packs them.
#[macro_export]
macro_rules! pack {
    ($input:expr, $result:expr) => {{
        use p3_recursion::VerifierCircuitResult;
        (
            $result.pack_public_inputs($input).expect("public inputs"),
            $result.pack_private_inputs($input).expect("private inputs"),
        )
    }};
}

/// Run `circuit` on the given packed inputs. `tamper` adds one to private input `i`.
pub fn run(
    circuit: &Circuit<EF>,
    public: &[EF],
    mut private: Vec<EF>,
    tamper: Option<usize>,
    set_npo: impl FnOnce(&mut CircuitRunner<'_, EF>),
) -> Result<Traces<EF>, String> {
    if let Some(i) = tamper {
        private[i] += EF::ONE;
    }
    let mut runner = circuit.runner();
    runner
        .set_public_inputs(public)
        .map_err(|e| format!("{e:?}"))?;
    runner
        .set_private_inputs(&private)
        .map_err(|e| format!("{e:?}"))?;
    set_npo(&mut runner);
    runner.run().map_err(|e| format!("{e:?}"))
}

/// The prover the D5 BLAKE3 backend would build (`FriRecursionBackendD5::non_primitive_*`,
/// `recursion::build_layer_prover`), for a concrete output config.
macro_rules! prepare_fn {
    ($name:ident, $SC:ty) => {
        pub fn $name(
            cfg: &$SC,
            circuit: &Circuit<EF>,
            params: &ProveNextLayerParams,
        ) -> PreparedCircuitProver<$SC> {
            let mut prover = BatchStarkProver::new(cfg.clone())
                .with_table_packing(params.table_packing.clone())
                .with_alu_variant(match params.constraint_profile {
                    ConstraintProfile::Standard => AirVariant::Baseline,
                    ConstraintProfile::RecursionOptimized => AirVariant::Optimized,
                });
            prover.register_table_prover(Box::new(CompressionTable));
            prover.register_table_prover(Box::new(SerializeTable));
            prover.register_table_prover(Box::new(RecomposeProver::<5>::new(1, true)));
            let preps: Vec<Box<dyn NpoPreprocessor<F>>> = vec![
                Box::new(Blake3CompressPreprocessor),
                Box::new(SerializeTable),
                recompose_preprocessor::<F>(true),
            ];
            let mut builders: Vec<Box<dyn NpoAirBuilder<$SC, 5>>> =
                vec![Box::new(CompressionTable), Box::new(SerializeTable)];
            builders.push(Box::new(RecomposeAirBuilder::<5>::new(1, true)));
            prover
                .prepare_circuit::<EF, 5>(circuit, &preps, &builders, params.constraint_profile)
                .expect("prepare circuit")
        }
    };
}
prepare_fn!(prepare_outer, OuterCfg);
prepare_fn!(prepare_keccak, KeccakStark);
