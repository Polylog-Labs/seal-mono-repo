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
    assert_eq!(
        hex(&Keccak256Hash.hash_slice(&[])),
        "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
    );
    assert_eq!(
        hex(&Keccak256Hash.hash_slice(b"abc")),
        "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
    );
    println!("Keccak-256 vectors 2");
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
    let ktree = |n| {
        fold_path(bytes(&[F::from_u32(n); 8]), &sib, |input| {
            Keccak256Hash.hash_slice(input)
        })
    };
    type PathHasher<'a> = dyn Fn(u32) -> [u8; 32] + 'a;
    let fs: [(&str, &PathHasher); 2] = [("Poseidon1", &p1tree), ("Keccak256", &ktree)];
    for (name, f) in fs {
        println!("root {name} {}", hex(&f(1)));
        for j in 0..128 {
            black_box(f(j));
        }
    }
    for i in 0..15 {
        for j in 0..fs.len() {
            let (name, f) = fs[(i + j) % fs.len()];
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
