use p3_field::{PrimeCharacteristicRing, PrimeField32};
use p3_keccak::Keccak256Hash;
use p3_koala_bear::{KoalaBear as F, default_koalabear_poseidon1_16};
use p3_symmetric::{CryptographicHasher, Permutation};
use std::{fmt::Write, hint::black_box};

// Linux CPU time keeps other jobs and cgroup throttling out of the elapsed samples.
fn thread_ns() -> u64 {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    assert_eq!(
        unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) },
        0
    );
    (ts.tv_sec as u64) * 1_000_000_000 + ts.tv_nsec as u64
}
fn hex(raw: &[u8]) -> String {
    let mut s = String::new();
    for b in raw {
        write!(&mut s, "{b:02x}").unwrap();
    }
    s
}
fn vectors() {
    let data: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(std::env::var("VECTORS").expect("run with ./run.sh")).unwrap(),
    )
    .unwrap();
    let mut n = 0;
    for test in data["cases"].as_array().unwrap() {
        let len = test["input_len"].as_u64().unwrap() as usize;
        let input: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
        let mut direct = blake3::Hasher::new();
        let mut keyed =
            blake3::Hasher::new_keyed(data["key"].as_str().unwrap().as_bytes().try_into().unwrap());
        let mut derive = blake3::Hasher::new_derive_key(data["context_string"].as_str().unwrap());
        for (label, h) in [
            ("hash", &mut direct),
            ("keyed_hash", &mut keyed),
            ("derive_key", &mut derive),
        ] {
            for part in input.chunks(61) {
                h.update(part);
            }
            let s = test[label].as_str().unwrap();
            let mut bytes = vec![0; s.len() / 2];
            h.finalize_xof().fill(&mut bytes);
            assert_eq!(hex(&bytes), s, "{label} length {len}");
            assert_eq!(h.finalize().to_hex().as_str(), &s[..64]);
        }
        assert_eq!(
            blake3::hash(&input).to_hex().as_str(),
            &test["hash"].as_str().unwrap()[..64]
        );
        n += 1;
    }
    assert_eq!(n, 35);
    assert_eq!(
        hex(&Keccak256Hash.hash_slice(&[])),
        "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    );
    assert_eq!(
        hex(&Keccak256Hash.hash_slice(b"abc")),
        "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
    );
    println!(
        "blake3_vectors {n} 3 modes full XOF + first 32 bytes + one-shot hash, keccak vectors 2"
    );
}
fn fold_path(
    mut node: [u8; 32],
    siblings: &[[u8; 32]; 32],
    hash: impl Fn(&[u8; 64]) -> [u8; 32],
) -> [u8; 32] {
    let mut p = [0; 64];
    for s in siblings {
        p[..32].copy_from_slice(&node);
        p[32..].copy_from_slice(s);
        node = hash(&p);
    }
    node
}
fn main() {
    vectors();
    let p = p3_poseidon1_air::num_cols::<16, 3, 0, 4, 20>();
    let b = p3_blake3_air::NUM_BLAKE3_COLS;
    let k = p3_keccak_air::NUM_KECCAK_COLS;
    println!(
        "trace widths P1 {p} B3_compression {b} K_f {k} K_rounds {}",
        p3_keccak_air::NUM_ROUNDS
    );
    assert_eq!(p, 164);
    let bytes = |x: &[F; 8]| -> [u8; 32] {
        let mut r = [0; 32];
        for (q, v) in r.chunks_exact_mut(4).zip(x) {
            q.copy_from_slice(&v.as_canonical_u32().to_be_bytes());
        }
        r
    };
    let siblings: [[F; 8]; 32] = std::array::from_fn(|j| {
        std::array::from_fn(|i| F::from_u32(((j * 8 + i + 1) * 7348591) as u32))
    });
    let sib = siblings.map(|x| bytes(&x));
    let p1 = default_koalabear_poseidon1_16();
    let one = |mut node: [F; 8]| {
        for next in &siblings {
            let mut state = [F::ZERO; 16];
            state[..8].copy_from_slice(&node);
            state[8..].copy_from_slice(next);
            node.copy_from_slice(&p1.permute(state)[..8]);
        }
        bytes(&node)
    };
    let p1tree = |n| one([F::from_u32(n); 8]);
    let b3tree = |n| {
        fold_path(bytes(&[F::from_u32(n); 8]), &sib, |input| {
            *blake3::hash(input).as_bytes()
        })
    };
    let ktree = |n| {
        fold_path(bytes(&[F::from_u32(n); 8]), &sib, |input| {
            Keccak256Hash.hash_slice(input)
        })
    };
    type PathHasher<'a> = dyn Fn(u32) -> [u8; 32] + 'a;
    let fs: [(&str, &PathHasher); 3] = [
        ("Poseidon1", &p1tree),
        ("BLAKE3", &b3tree),
        ("Keccak256", &ktree),
    ];
    for (name, f) in fs {
        println!("root {name} {}", hex(&f(1)));
        for j in 0..128 {
            black_box(f(j));
        }
    }
    for i in 0..15 {
        for j in 0..3 {
            let (name, f) = fs[(i + j) % 3];
            let n = 2000;
            let start = thread_ns();
            for m in 0..n {
                black_box(f(black_box(m)));
            }
            println!(
                "path_ns {i} {name} {:.2}",
                (thread_ns() - start) as f64 / n as f64
            );
        }
    }
}
