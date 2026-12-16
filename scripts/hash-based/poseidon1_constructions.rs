//! Reference computations for the Poseidon1 constructions in recursive V1.
//! Regenerate the round constants and share field arithmetic. Evaluate the dense
//! matrix directly, without using the production permutation or sponge.
use std::array::from_fn;

use p3_challenger::{CanObserve, CanSample, CanSampleBits, GrindingChallenger};
use p3_field::{BasedVectorSpace, PrimeCharacteristicRing, PrimeField32};
use p3_koala_bear::{KOALABEAR_POSEIDON1_RC_16, default_koalabear_poseidon1_16};
use p3_symmetric::{CryptographicHasher, PseudoCompressionFunction};
use p3_uni_stark::StarkGenericConfig;
use seal_agg::batch::{P100_BATCH, node_digest, slots_digest};
use seal_agg::cfg::{Chal, Compress, EF, F, Hash, InnerCfg, OuterCfg, SALT};
use seal_core::hash::{self, Digest};
use seal_core::note::{self, Owner};
use seal_core::pending::PendingNote;

type State = [F; 16];

// Poseidon1 Grain-LFSR seed, MSB first. Prime field, power S-box, 31-bit
// elements, width 16, eight full rounds and twenty partial rounds.
fn round_constants() -> [State; 28] {
    let mut state = [1u8; 80];
    let mut pos = 0;
    for (value, bits) in [(1u8, 2), (0, 4), (31, 12), (16, 12), (8, 10), (20, 10)] {
        for i in (0..bits).rev() {
            state[pos] = ((u16::from(value) >> i) & 1) as u8;
            pos += 1;
        }
    }
    let mut clock = || {
        let bit = state[0] ^ state[13] ^ state[23] ^ state[38] ^ state[51] ^ state[62];
        state.rotate_left(1);
        state[79] = bit;
        u32::from(bit)
    };
    for _ in 0..160 {
        clock();
    }
    // Keep the second bit of each pair only when the first is set.
    let mut field = || loop {
        let mut value = 0;
        for _ in 0..31 {
            while clock() == 0 {
                clock();
            }
            value = (value << 1) | clock();
        }
        if value < F::ORDER_U32 {
            break F::new(value);
        }
    };
    from_fn(|_| from_fn(|_| field()))
}

static CONSTANTS: std::sync::LazyLock<[State; 28]> = std::sync::LazyLock::new(round_constants);

#[test]
fn grain_parameters() {
    assert_eq!(*CONSTANTS, KOALABEAR_POSEIDON1_RC_16);
}

fn permute(mut state: State) -> State {
    // First column as in SealStark.PoseidonRows.mdsColumn.
    const COL: [u32; 16] = [1, 3, 13, 22, 67, 2, 15, 63, 101, 1, 2, 17, 11, 1, 51, 1];
    for (round, constants) in CONSTANTS.iter().enumerate() {
        for (i, lane) in state.iter_mut().enumerate() {
            *lane += constants[i];
            if i == 0 || !(4..24).contains(&round) {
                *lane = lane.cube();
            }
        }
        state = from_fn(|i| {
            (0..16)
                .map(|j| F::new(COL[(16 + i - j) % 16]) * state[j])
                .sum()
        });
    }
    state
}

fn first(state: State) -> Digest {
    state[..8].try_into().unwrap()
}

fn tagged(tag: &[u8; 4], fields: &[&[F]]) -> Digest {
    let mut input = vec![F::new(u32::from_be_bytes(*tag))];
    for part in fields {
        input.extend_from_slice(part);
    }
    first(permute(input.try_into().unwrap()))
}

fn compress(a: Digest, b: Digest) -> Digest {
    first(permute([a, b].concat().try_into().unwrap()))
}

fn words<const N: usize>(start: u32) -> [F; N] {
    from_fn(|i| F::new(start + i as u32))
}

#[test]
fn note_and_pending_encodings() {
    let sk = words(11);
    let pk = tagged(b"PK04", &[&sk, &[F::ZERO; 7]]);
    assert_eq!(note::pk(&sk), pk);
    let blind = words(31);
    let pre = tagged(b"PRE4", &[&pk, &blind]);
    assert_eq!(Owner { pk, blind }.pre(), pre);
    let scope = words(41);
    let asset = words(51);
    let refund_pk = note::pk(&words(61));
    let rho = words(71);
    let pair = compress(pk, refund_pk);
    let pending_pre = tagged(b"PEN5", &[&pair, &rho]);
    let dummy = words(81);

    // These four digest words are also checked by Poseidon1KB16.t.sol.
    let inner = tagged(b"NOT4", &[&pre, &asset, &[F::ZERO]]);
    let word = |d: &Digest| hash::digest_word(d).map(|b| format!("{b:02x}")).concat();
    assert_eq!(
        word(&inner),
        "7e2a86444f2e625c5a079f1a17783a943576a7d923bc44821885bd820d9a2ca9"
    );
    let expected = [
        "6611c6d3040cf72e275e61ee6a4c2a1118a303a366b8790e4cbfbeb54abaffb8",
        "273fd99b0903d68246cb275b722b0647337b07ac049cfca659db9e8a15fa1ba7",
        "6e1656423fdb2c28750bab626620d8363b1bd23d034b296b55de70616d5b3fcf",
        "56f55cb60fa2ff804c2b50cd380e35957da018375b9ac9691d75bd7f5b4edcfb",
    ];
    let amounts = [0, 1, 0x0123_4567_89ab_cdef_fedc_ba98_7654_3210, u128::MAX];
    for (shares, expected_word) in amounts.into_iter().zip(expected) {
        let pending = PendingNote {
            recipient_pk: pk,
            refund_pk,
            rho,
            asset,
            shares,
        };
        assert_eq!(pending.pair(), pair);
        assert_eq!(pending.pre(), pending_pre);
        let limbs = from_fn(|i| F::new(((shares >> (16 * i)) & 0xffff) as u32));
        let commit = |p: Digest| compress(tagged(b"NOT4", &[&p, &asset, &[F::ZERO]]), limbs);
        let cm = commit(pre);
        assert_eq!(word(&cm), expected_word);
        let pending_cm = commit(pending_pre);
        assert_eq!(note::commitment(&pre, &asset, shares), cm);
        assert_eq!(pending.commitment(), pending_cm);
        for index in [0, 0x1122_3344, u32::MAX] {
            let pos = [F::new(index & 0xffff), F::new(index >> 16)];
            let key = tagged(b"NF04", &[&sk, &pos, &scope]);
            let disabled = tagged(b"NFD4", &[&sk, &pos, &scope]);
            let claim = tagged(b"NFP5", &[&pending_pre, &scope, &pos]);
            assert_eq!(note::nullifier(&sk, &cm, index, &scope), compress(cm, key));
            assert_eq!(
                note::nullifier_dummy(&sk, &dummy, index, &scope),
                compress(dummy, disabled)
            );
            assert_eq!(
                pending.nullifier(&scope, index),
                compress(pending_cm, claim)
            );
        }
    }
}

fn sponge(message: &[F]) -> Digest {
    let mut state = [F::ZERO; 16];
    for chunk in message.chunks(8) {
        // A 76-word slot leaves four rate lanes from the previous state.
        state[..chunk.len()].copy_from_slice(chunk);
        state = permute(state);
    }
    first(state)
}

#[test]
fn trees_and_commitments() {
    let mmcs = Compress::new(default_koalabear_poseidon1_16());
    let leaves = Hash::new(default_koalabear_poseidon1_16());
    let left = words(91);
    let right = words(101);
    let expected = compress(left, right);
    assert_eq!(hash::compress(&left, &right), expected);
    assert_eq!(mmcs.compress([left, right]), expected);
    let parent = sponge(&[left, right].concat());
    assert_eq!(node_digest(&left, &right), parent);
    assert_ne!(parent, expected);
    assert_eq!(SALT, 5);
    for width in 8..=16 {
        for extra in [0, SALT] {
            let input = &words::<21>(100)[..width + extra];
            let actual: Digest = leaves.hash_iter(input.iter().copied());
            assert_eq!(actual, sponge(input));
        }
    }

    let rows = words::<{ 76 * 16 }>(1000);
    let mut level: Vec<_> = rows.chunks_exact(76).map(sponge).collect();
    for span in [2, 4, 8, 16] {
        level = level
            .chunks_exact(2)
            .map(|pair| sponge(&pair.concat()))
            .collect();
        for (slots, expected) in rows.chunks_exact(76 * span).zip(&level) {
            assert_eq!(slots_digest(slots, 76), *expected);
        }
    }
}

// Duplex absorbs clear unfilled rate lanes and add the length to lane eight.
// Squeezes permute the entire state unchanged. Output lanes are consumed in reverse.
fn step(mut state: State, input: &[F]) -> State {
    if !input.is_empty() {
        state[..8].fill(F::ZERO);
        state[..input.len()].copy_from_slice(input);
        state[8] += F::from_usize(input.len());
    }
    permute(state)
}

fn check_challenger(mut c: Chal, len: usize, pow: usize) {
    let msg = words::<17>(200);
    let mut state = [F::ZERO; 16];
    for chunk in msg[..len].chunks(8) {
        for word in chunk {
            c.observe(*word);
        }
        state = step(state, chunk);
    }
    if len == 0 {
        state = step(state, &[]);
    }
    // Two quintic draws cross a rate boundary.
    let a: EF = c.sample();
    let b: EF = c.sample();
    let next = step(state, &[]);
    let values: Vec<_> = state[..8]
        .iter()
        .rev()
        .chain(next[..8].iter().rev())
        .copied()
        .collect();
    for (sample, expected) in [(a, &values[..5]), (b, &values[5..10])] {
        assert_eq!(
            <EF as BasedVectorSpace<F>>::as_basis_coefficients_slice(&sample),
            expected
        );
    }
    // A new absorption discards six buffered outputs, including after a zero word.
    // For 200..208, the dense reference gives 6287 as the first positive
    // witness whose next output is a multiple of 2^16.
    let witness = F::new(if len == 8 { 6287 } else { 317 });
    c.observe(F::ZERO);
    state = step(next, &[F::ZERO, witness]);
    if len == 8 {
        assert_eq!(pow, 16);
        assert_eq!(state[7].as_canonical_u32(), 54_067_200);
    }
    let mask = (1u32 << pow) - 1;
    assert_eq!(
        c.check_witness(pow, witness),
        state[7].as_canonical_u32() & mask == 0
    );
    for (i, bits) in [8, 16, 24].into_iter().enumerate() {
        let expected = state[6 - i].as_canonical_u32() as usize & ((1 << bits) - 1);
        assert_eq!(c.sample_bits(bits), expected);
    }
}

#[test]
fn client_and_intermediate_challengers() {
    let p = P100_BATCH;
    let inner = InnerCfg::new_os(p.inner);
    let outer = OuterCfg::new(p.outer);
    for len in 0..=17 {
        check_challenger(inner.initialise_challenger(), len, p.inner.query_pow_bits);
        check_challenger(outer.initialise_challenger(), len, p.outer.query_pow_bits);
    }
}
