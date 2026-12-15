//! The child relation of a batch: the AIR its client proofs are for, the statement size per
//! slot, witness → proof, and the padding witness. The aggregator, its layers and the root key
//! depend on the child only through [`Child`]. The one child is [`Transact`]
//! (`TransactAir<2, 3>`, 124 public values per slot; docs/SPEC.md §2, §7, §B).
//!
//! The root statement is always the 16-limb keccak digest of the slots' public values
//! (§B.5), whatever [`Child::SLOT_PV`] is, so the root verifier's statement does not change
//! with the child; its key does (every layer pins its child's key).

use std::marker::PhantomData;
use std::sync::LazyLock;

use p3_field::PrimeCharacteristicRing;
use p3_uni_stark::{Proof, prove as stark_prove, verify as stark_verify};
use rand::rngs::StdRng;
use seal_core::note::{random_digest, random_sk};
use seal_core::trace::transact::{self, Input, Output};
use seal_core::transact::TransactAir as TransactAirN;
use serde::{Deserialize, Serialize};

use crate::batch::BatchParams;
use crate::cfg::{F, InnerCfg};
use crate::recair::{ChildAir, RecAir};

/// A relation whose client proofs a batch aggregates.
pub trait Child: Sized + 'static {
    /// The client AIR (one uni-STARK table, no preprocessing).
    type Air: ChildAir;
    /// What a client proves from.
    type Witness;
    /// Public values per slot: the length of every client proof's statement.
    const SLOT_PV: usize;

    /// The pinned AIR, wrapped for the recursive verifier. The level-1 owner borrows it for its
    /// lifetime, so it lives in a static.
    fn rec_air() -> &'static RecAir<Self::Air>;

    /// A ZK client proof of `w` under `cfg`.
    fn prove(cfg: &InnerCfg, w: &Self::Witness) -> ClientProof<Self>;

    /// Native verification of a client proof under `cfg`.
    fn verify(cfg: &InnerCfg, c: &ClientProof<Self>) -> bool;

    /// The witness of an empty slot: valid, but never against a pool root, so the pool skips
    /// the slot (docs/SPEC.md §B.2). Draws only from `rng`.
    fn padding_witness(rng: &mut StdRng) -> Self::Witness;

    /// Prove for the batch path with fresh masks and salts from OS randomness.
    fn prove_client(p: &BatchParams, w: &Self::Witness) -> ClientProof<Self> {
        Self::prove(&InnerCfg::new_os(p.inner), w)
    }

    /// Check a client proof natively under the pinned inner config.
    fn verify_client(p: &BatchParams, c: &ClientProof<Self>) -> bool {
        Self::verify(&InnerCfg::for_verifier(p.inner), c)
    }

    /// Prove a fresh padding witness with the same randomness policy as a real client.
    fn padding_proof(p: &BatchParams) -> ClientProof<Self> {
        let w = Self::padding_witness(&mut rand::make_rng());
        Self::prove_client(p, &w)
    }
}

/// A client proof for the batch path and its public values ([`Child::SLOT_PV`] of them). The
/// type parameter only tags the relation; the serialized form is the proof and the values.
#[derive(Serialize, Deserialize)]
#[serde(bound = "")]
pub struct ClientProof<C: Child = Transact> {
    pub proof: Proof<InnerCfg>,
    pub pv: Vec<F>,
    #[serde(skip)]
    child: PhantomData<C>,
}

impl<C: Child> ClientProof<C> {
    pub fn new(proof: Proof<InnerCfg>, pv: Vec<F>) -> Self {
        Self {
            proof,
            pv,
            child: PhantomData,
        }
    }
    pub fn to_bytes(&self) -> Vec<u8> {
        postcard::to_allocvec(self).expect("serialize client proof")
    }
    pub fn from_bytes(b: &[u8]) -> Result<Self, postcard::Error> {
        postcard::from_bytes(b)
    }
}

/// The transact relation, `TransactAir<2, 3>` (docs/SPEC.md §2.2): 124 public values per
/// slot, `root[16] ‖ nf[2][16] ‖ cmOut[3][16] ‖ pubAsset[6] ‖ publicOut[8] ‖ ctx[8] ‖ scope[5] ‖
/// refund`.
pub struct Transact;

type TransactAir = TransactAirN<2, 3>;
type TransactWitness = transact::TransactWitness<2, 3>;

static TRANSACT_AIR: LazyLock<RecAir<TransactAir>> = LazyLock::new(|| RecAir(TransactAir::new()));

impl Child for Transact {
    type Air = TransactAir;
    type Witness = TransactWitness;
    const SLOT_PV: usize = 124;

    fn rec_air() -> &'static RecAir<TransactAir> {
        &TRANSACT_AIR
    }

    fn prove(cfg: &InnerCfg, w: &TransactWitness) -> ClientProof<Self> {
        let a = TransactAir::new();
        let pv = transact::public_values(w);
        debug_assert_eq!(pv.len(), Self::SLOT_PV);
        let trace = transact::generate_trace(
            &a,
            w,
            seal_core::config::trace_capacity_bits(cfg.p.log_blowup),
        );
        let proof = stark_prove(cfg, &a, trace, &pv).expect("honest witness proves");
        ClientProof::new(proof, pv)
    }

    fn verify(cfg: &InnerCfg, c: &ClientProof<Self>) -> bool {
        stark_verify(cfg, &TransactAir::new(), &c.proof, &c.pv).is_ok()
    }

    /// Both inputs disabled (dummy nullifiers, no membership, zero shares), so `root` is
    /// unconstrained: a random digest, never a pool root. Three zero-share outputs to random
    /// precommitments, `publicOut = 0`, `ctx = 0`, `scope = 0`, `refund = 0`.
    fn padding_witness(rng: &mut StdRng) -> TransactWitness {
        let mut input = || Input::Dummy {
            sk: random_sk(rng),
            rho: random_digest(rng),
        };
        let inputs = [input(), input()];
        let root = random_digest(rng);
        let outputs = [
            Output {
                pre: random_digest(rng),
                shares: 0,
            },
            Output {
                pre: random_digest(rng),
                shares: 0,
            },
            Output {
                pre: random_digest(rng),
                shares: 0,
            },
        ];
        TransactWitness {
            asset: [F::ZERO; 6],
            root,
            inputs,
            outputs,
            public_out: 0,
            ctx: [F::ZERO; 8],
            scope: [F::ZERO; 5],
            refund: false,
        }
    }
}
