//! Statement parameters shared by the AIRs and the native hash functions (`seal_core::hash`).

/// A BLAKE3 digest, losslessly encoded as consecutive little-endian u16 limbs.
pub const DIGEST: usize = 16;
pub const BLOCK_LIMBS: usize = 2 * DIGEST;
pub const TAG_LIMBS: usize = 2;
pub const ASSET_WORDS: usize = ASSET_LIMBS * 2;
pub const SCOPE_WORDS: usize = SCOPE_LEN * 2;
pub const SK_WORDS: usize = SK_LEN * 2;

/// Tree depth: 2^32 leaves.
pub const DEPTH: usize = 32;

/// "PK04": public key.
pub const TAG_PK: u32 = 0x504b_3034;
/// "PRE4": precommitment.
pub const TAG_PRE: u32 = 0x5052_4534;
/// "NOT4": first block of a note commitment.
pub const TAG_NOTE: u32 = 0x4e4f_5434;
/// "NF04": nullifier key of a note.
pub const TAG_NF: u32 = 0x4e46_3034;
/// "NFD4": dummy nullifier key.
pub const TAG_NF_DUMMY: u32 = 0x4e46_4434;
/// "PEN5": precommitment of a pending (reclaimable) note (docs/SPEC.md §1.7).
pub const TAG_PEND: u32 = 0x5045_4e35;
/// "NFP5": nullifier key of a pending note (docs/SPEC.md §1.7).
pub const TAG_NF_PEND: u32 = 0x4e46_5035;

/// A Poseidon1 domain tag: an ASCII word read as a big-endian u32 (< p), placed in lane 0 of the
/// first permutation of one hash (docs/SPEC.md §0.2, §1.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tag {
    /// The constant's name.
    pub name: &'static str,
    pub value: u32,
    /// The permutation input, lane 0 first, as docs/SPEC.md writes it.
    pub input: &'static str,
    /// What the hash computes.
    pub hashes: &'static str,
    /// The section of docs/SPEC.md that defines it.
    pub spec: &'static str,
}

/// Every Poseidon1 domain tag of the statement. `seal_core::domains` checks that the code defines
/// no other, renders docs/SPEC.md §1.1 from this list, and checks the tags pairwise distinct;
/// the AIR tests check that each row accepts exactly its own tag in lane 0.
pub const TAGS: [Tag; 7] = [
    Tag {
        name: "TAG_PK",
        value: TAG_PK,
        input: "TAG_PK ‖ sk ‖ 0^7",
        hashes: "public key",
        spec: "§1.2",
    },
    Tag {
        name: "TAG_PRE",
        value: TAG_PRE,
        input: "TAG_PRE ‖ pk ‖ blind[7]",
        hashes: "precommitment",
        spec: "§1.4",
    },
    Tag {
        name: "TAG_NOTE",
        value: TAG_NOTE,
        input: "TAG_NOTE ‖ pre ‖ asset[6] ‖ 0",
        hashes: "note commitment, first block",
        spec: "§1.4",
    },
    Tag {
        name: "TAG_NF",
        value: TAG_NF,
        input: "TAG_NF ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope[5]",
        hashes: "nullifier key of a note",
        spec: "§1.5",
    },
    Tag {
        name: "TAG_NF_DUMMY",
        value: TAG_NF_DUMMY,
        input: "TAG_NF_DUMMY ‖ sk ‖ idx_lo ‖ idx_hi ‖ scope[5]",
        hashes: "nullifier key of a disabled input",
        spec: "§1.5",
    },
    Tag {
        name: "TAG_PEND",
        value: TAG_PEND,
        input: "TAG_PEND ‖ pair ‖ rho[7]",
        hashes: "precommitment of a pending note",
        spec: "§1.7",
    },
    Tag {
        name: "TAG_NF_PEND",
        value: TAG_NF_PEND,
        input: "TAG_NF_PEND ‖ pendPre ‖ scope[5] ‖ idx_lo ‖ idx_hi",
        hashes: "nullifier key of a pending note",
        spec: "§1.7",
    },
];

/// Elements of a pool's scope, the five free lanes of a nullifier key (docs/SPEC.md §1.6).
pub const SCOPE_LEN: usize = 5;
/// Bits per scope limb (30, as the ctx limbs).
pub const SCOPE_LIMB_BITS: usize = 30;

/// Spending key elements.
pub const SK_LEN: usize = 8;
/// Blinding elements of a precommitment.
pub const BLIND_LEN: usize = 7;
/// Asset id limbs (27 bits each).
pub const ASSET_LIMBS: usize = 6;
pub const ASSET_LIMB_BITS: usize = 27;
/// Share limbs (16 bits each, 128 bits).
pub const SHARE_LIMBS: usize = 8;
pub const LIMB_BITS: usize = 16;
