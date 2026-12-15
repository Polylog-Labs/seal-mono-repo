//! Domain separation (docs/SPEC.md §1.1): every BLAKE3 tag, keccak256 domain, EIP-712 domain
//! and key-derivation label of the protocol, in one inventory.
//!
//! `seal-stark gen-domains` renders the tables of docs/SPEC.md §1.1 and the forge vectors
//! `contracts/testdata/domains.json` from it. The tests check that:
//! * the code (Rust, the hand-written Solidity, the memo client) defines no tag, domain or
//!   key-derivation label the inventory lacks, and the inventory none the code lacks;
//! * the entries of each kind are pairwise distinct, and the BLAKE3 tags occupy the first four bytes;
//! * the Rust constants are the inventory's (`Domains.t.sol` checks the Solidity ones against
//!   the vectors);
//! * the SPEC tables and the vectors are the rendered ones.

use std::fmt::Write as _;

use p3_field::PrimeField32;
use sha3::{Digest as _, Keccak256};

use crate::F;
use crate::note::{MODE_AAVE, MODE_IDLE};
use crate::pending::REFUND_DELAY;
use crate::statement::{CTX_LIMB_BITS, CTX_LIMBS, CTX_WORDS, SCOPE_WORDS, bytes32};
use seal_air::params::{
    ASSET_LIMB_BITS, ASSET_LIMBS, DEPTH, DIGEST, LIMB_BITS, SCOPE_LEN, SHARE_LIMBS, TAG_NOTE,
};
pub use seal_air::params::{TAGS, Tag};

/// `IntentAdapter.INTENT_DOMAIN = keccak256("pq3.intent.dutch")`'s preimage (SPEC §4.3).
pub const INTENT_DOMAIN: &str = "pq3.intent.dutch";
/// `RfqAdapter.RFQ_DOMAIN = keccak256("pq3.rfq")`'s preimage (SPEC §4.4).
pub const RFQ_DOMAIN: &str = "pq3.rfq";

/// How word 0 of a keccak preimage is formed from its ASCII.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Word0 {
    /// `bytes32("…")`: the ASCII, left-aligned and zero-padded.
    Ascii,
    /// `keccak256("…")`.
    Keccak,
}

/// A keccak256 domain: word 0 of a fixed-width `abi.encode` of static types.
#[derive(Clone, Copy, Debug)]
pub struct KeccakDomain {
    /// The Solidity constant.
    pub name: &'static str,
    pub word0: Word0,
    pub ascii: &'static str,
    /// ABI words of the preimage, word 0 included.
    pub words: usize,
    /// The words after word 0.
    pub encodes: &'static str,
    /// The hand-written Solidity files that define it.
    pub sol: &'static [&'static str],
    /// The Rust definition, if any.
    pub rust: &'static str,
    pub spec: &'static str,
}

/// The `EIP712Domain` type string both signing contracts use.
pub const EIP712_DOMAIN_TYPE: &str =
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

/// The actionHash of every batch client proof: this ASCII tag left-aligned in a zero-padded
/// bytes32 (`SealPool.BATCH_TAG`). A proof bound to it settles only through the batch route.
pub const BATCH_TAG: &str = "seal/batch";

/// [`BATCH_TAG`] as the transact context's actionHash word.
pub const BATCH_ACTION_HASH: [u8; 32] = {
    let tag = BATCH_TAG.as_bytes();
    let mut word = [0u8; 32];
    let mut i = 0;
    while i < tag.len() {
        word[i] = tag[i];
        i += 1;
    }
    word
};

/// Every keccak256 domain. The Solidity constant `keccak256("…")` or `bytes32 … = "…"` of each is
/// found in `sol`, and no other.
pub const KECCAK_DOMAINS: [KeccakDomain; 9] = [
    KeccakDomain {
        name: "CTX_TAG",
        word0: Word0::Ascii,
        ascii: "seal/transact-ctx-hint",
        words: CTX_WORDS,
        encodes: "chainId, pool, recipient, relayer, fee, actionHash, memoHash, hint, expiry",
        sol: &["TransactPV.sol"],
        rust: "seal_core::statement::CTX_TAG",
        spec: "§2.2, §6.2",
    },
    KeccakDomain {
        name: "SCOPE_TAG",
        word0: Word0::Ascii,
        ascii: "seal/scope",
        words: SCOPE_WORDS,
        encodes: "chainId, pool",
        sol: &["TransactPV.sol"],
        rust: "seal_core::statement::SCOPE_TAG",
        spec: "§1.6",
    },
    KeccakDomain {
        name: "INTENT_DOMAIN",
        word0: Word0::Keccak,
        ascii: INTENT_DOMAIN,
        words: 13,
        encodes: "chainId, adapter, IntentTerms (10 words)",
        sol: &["IntentAdapter.sol"],
        rust: "seal_core::domains::INTENT_DOMAIN",
        spec: "§4.3",
    },
    KeccakDomain {
        name: "RFQ_DOMAIN",
        word0: Word0::Keccak,
        ascii: RFQ_DOMAIN,
        words: 7,
        encodes: "chainId, adapter, makerNote, takerNote, deadline, nonce",
        sol: &["RfqAdapter.sol"],
        rust: "seal_core::domains::RFQ_DOMAIN",
        spec: "§4.4",
    },
    KeccakDomain {
        name: "CALL_DOMAIN",
        word0: Word0::Keccak,
        ascii: "pq3.call.v1",
        words: 5,
        encodes: "chainId, factory, pool, keccak256(abi.encode(action))",
        sol: &["CallAdapter.sol"],
        rust: "",
        spec: "§4.15",
    },
    KeccakDomain {
        name: "CONVERT_DOMAIN",
        word0: Word0::Keccak,
        ascii: "pq3.convert",
        words: 5,
        encodes: "chainId, adapter, toPosition, ownerPrecommitment",
        sol: &["ConvertAdapter.sol"],
        rust: "",
        spec: "§4.11",
    },
    KeccakDomain {
        name: "DOMAIN_TYPEHASH",
        word0: Word0::Keccak,
        ascii: EIP712_DOMAIN_TYPE,
        words: 5,
        encodes: "keccak256(name), keccak256(version), chainId, verifyingContract",
        sol: &["DepositAdapter.sol", "SealDepositAddress.sol"],
        rust: "",
        spec: "§4.8, §4.12",
    },
    KeccakDomain {
        name: "DEPOSIT_TYPEHASH",
        word0: Word0::Keccak,
        ascii: "DepositRequest(address owner,uint256 position,uint256 amount,bytes32 precommitment,uint256 minShares,bytes32 memoHash,bytes32 hint,address executor,uint256 maxFee,uint256 nonce,uint256 deadline)",
        words: 12,
        encodes: "the 11 fields of DepositRequest",
        sol: &["DepositAdapter.sol"],
        rust: "",
        spec: "§4.8",
    },
    KeccakDomain {
        name: "RESCUE_TYPEHASH",
        word0: Word0::Keccak,
        ascii: "Rescue(address token,address to,uint256 fee,uint256 nonce,uint256 deadline)",
        words: 6,
        encodes: "the 5 fields of Rescue",
        sol: &["SealDepositAddress.sol"],
        rust: "",
        spec: "§4.12",
    },
];

/// An EIP-712 signing domain: `EIP712Domain(name, version, chainId, verifyingContract)`.
#[derive(Clone, Copy, Debug)]
pub struct Eip712Domain {
    /// The contract, defined in `<contract>.sol`.
    pub contract: &'static str,
    pub name: &'static str,
    pub version: &'static str,
    /// The primary type's `KECCAK_DOMAINS` entry.
    pub primary: &'static str,
    pub spec: &'static str,
}

/// Every EIP-712 domain (the two ECDSA exceptions of docs/SPEC.md: sponsored deposits and the
/// deposit-address rescuer).
pub const EIP712_DOMAINS: [Eip712Domain; 2] = [
    Eip712Domain {
        contract: "DepositAdapter",
        name: "Seal Deposit",
        version: "1",
        primary: "DEPOSIT_TYPEHASH",
        spec: "§4.8",
    },
    Eip712Domain {
        contract: "SealDepositAddress",
        name: "SEAL Deposit Address",
        version: "1",
        primary: "RESCUE_TYPEHASH",
        spec: "§4.12",
    },
];

/// A key-derivation label of the wallet (`clients/memo/src/memo.ts`, `seal_core::keys`), as the
/// memo client's source literal; `${…}` marks a value filled in at run time (`{…}` in Rust).
#[derive(Clone, Copy, Debug)]
pub struct KdfLabel {
    /// `HKDF-SHA256(ikm, salt, info)` or BIP39's `PBKDF2-SHA512`.
    pub kdf: &'static str,
    pub ikm: &'static str,
    /// A source literal, or an expression in `(…)`.
    pub salt: &'static str,
    pub info: &'static str,
    pub derives: &'static str,
    /// The source files that use it: [`MEMO_TS`], [`KEYS_RS`] or both.
    pub code: &'static [&'static str],
}

/// The memo client's file, relative to the repository root.
pub const MEMO_TS: &str = "clients/memo/src/memo.ts";
/// The Rust wallet keys (`seal_core::keys`), relative to the repository root.
pub const KEYS_RS: &str = "crates/seal-core/src/keys.rs";

const BOTH: &[&str] = &[MEMO_TS, KEYS_RS];
const RUST: &[&str] = &[KEYS_RS];
const TS: &[&str] = &[MEMO_TS];

/// Every key-derivation label (client side only, docs/SPEC.md §1.2, §4.13).
pub const KDF_LABELS: [KdfLabel; 15] = [
    KdfLabel {
        kdf: "PBKDF2-SHA512",
        ikm: "the 24 words",
        salt: "mnemonic",
        info: "",
        derives: "the root seed (BIP39, 2048 rounds)",
        code: BOTH,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "root seed",
        salt: "seal.root",
        info: "seal.root|spend",
        derives: "the spending key `sk` (8 elements, `elems`)",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "root seed",
        salt: "seal.root",
        info: "seal.root|xwing",
        derives: "viewing secret `vk`",
        code: BOTH,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "root seed",
        salt: "seal.root",
        info: "seal.root|recovery",
        derives: "recovery key `R`",
        code: BOTH,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "root seed",
        salt: "seal.root",
        info: "seal.root|link",
        derives: "payment-link root `Lk`",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "root seed",
        salt: "seal.root",
        info: "seal.root|deposit-address",
        derives: "deposit-address root `D`",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`R`",
        salt: "seal.secret",
        info: "seal.secret|${kind}|${chainId}|${pool}|${nonce}|${index}",
        derives: "note secrets: `blind` and `rho` (7 elements, `elems`)",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`vk`",
        salt: "seal.xwing",
        info: "seal.xwing|${use}",
        derives: "X-Wing key seed (`use` = `viewing`)",
        code: TS,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "X-Wing shared secret",
        salt: "(ct ‖ EK)",
        info: "seal.xwing.payload-key",
        derives: "envelope AEAD key",
        code: TS,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "X-Wing shared secret",
        salt: "(ct ‖ EK)",
        info: "seal.xwing.payload-commitment",
        derives: "envelope key commitment",
        code: TS,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`R`",
        salt: "seal.hint",
        info: "seal.hint|action|${chainId}|${pool.toLowerCase()}|a:${bytesToHex(nullifier)}|${digest}",
        derives: "hint keystream, 31 bytes",
        code: BOTH,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`R`",
        salt: "seal.hint",
        info: "seal.hint|deposit|${chainId}|${pool}|d:${nonce}",
        derives: "deposit-hint tag, 15 bytes",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`Lk`",
        salt: "seal.link",
        info: "spend|${chainId}|${pool}|a:${nf0}",
        derives: "a payment link's `sk` (8 elements, `elems`)",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`Lk`",
        salt: "seal.link",
        info: "xwing|${chainId}|${pool}|a:${nf0}",
        derives: "a payment link's viewing secret",
        code: RUST,
    },
    KdfLabel {
        kdf: "HKDF-SHA256",
        ikm: "`D`",
        salt: "seal.deposit-address",
        info: "nonce|${chainId}|${factory}|${position}|${maxFee}|${maxFeeBps}|${index}",
        derives: "a deposit address's 16-byte deposit nonce",
        code: RUST,
    },
];

/// A label's text before its first run-time value: the whole label when it has none.
pub fn fixed_prefix(label: &str) -> &str {
    label.split("${").next().unwrap_or(label)
}

fn keccak(b: &[u8]) -> [u8; 32] {
    Keccak256::digest(b).into()
}

impl KeccakDomain {
    /// Word 0 of every preimage of the domain.
    pub fn word0(&self) -> [u8; 32] {
        match self.word0 {
            Word0::Ascii => bytes32(self.ascii.as_bytes()),
            Word0::Keccak => keccak(self.ascii.as_bytes()),
        }
    }
}

/// The ASCII of a BLAKE3 tag, as the SPEC quotes it.
pub fn tag_ascii(value: u32) -> String {
    value.to_be_bytes().iter().map(|&b| b as char).collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().fold(String::from("0x"), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    })
}

/// A label for a table cell: a source literal quoted, an expression as is; `|` escaped.
fn cell(label: &str) -> String {
    let c = match label {
        "" => "—".into(),
        l if l.starts_with('(') => l.trim_matches(['(', ')']).into(),
        l => format!("`\"{l}\"`"),
    };
    c.replace('|', "\\|")
}

/// The opening marker of the generated block in docs/SPEC.md.
pub const SPEC_BEGIN: &str =
    "<!-- domains: generated by `seal-stark gen-domains` from seal_core::domains; do not edit -->";
/// Its closing marker.
pub const SPEC_END: &str = "<!-- /domains -->";

/// The tables of docs/SPEC.md §1.1, between [`SPEC_BEGIN`] and [`SPEC_END`].
pub fn spec_tables() -> String {
    let mut s = String::new();
    let _ = writeln!(s, "{SPEC_BEGIN}");
    let _ = writeln!(s);
    let _ = writeln!(
        s,
        "**BLAKE3 tags.** Each input starts with four literal ASCII bytes."
    );
    let _ = writeln!(s);
    let _ = writeln!(s, "| Tag | Value | Input, tag first | Hashes | |");
    let _ = writeln!(s, "|---|---|---|---|---|");
    for t in TAGS {
        let _ = writeln!(
            s,
            "| `{}` | `0x{:08x}` \"{}\" | `{}` | {} | {} |",
            t.name,
            t.value,
            tag_ascii(t.value),
            t.input,
            t.hashes,
            t.spec
        );
    }
    let _ = writeln!(s);
    let _ = writeln!(
        s,
        "**keccak256 domains.** Word 0 of a fixed-width `abi.encode` of static types (one 32-byte\n\
         word per field):"
    );
    let _ = writeln!(s);
    let _ = writeln!(s, "| Domain | Word 0 | Words | Then | Defined in | |");
    let _ = writeln!(s, "|---|---|---|---|---|---|");
    for d in KECCAK_DOMAINS {
        let w0 = match d.word0 {
            Word0::Ascii => format!("`bytes32(\"{}\")`", d.ascii),
            Word0::Keccak => format!("`keccak256(\"{}\")`", d.ascii),
        };
        let mut at: Vec<String> = d.sol.iter().map(|f| format!("`{f}`")).collect();
        if !d.rust.is_empty() {
            at.push(format!("`{}`", d.rust));
        }
        let _ = writeln!(
            s,
            "| `{}` | {} | {} | {} | {} | {} |",
            d.name,
            w0,
            d.words,
            d.encodes,
            at.join(", "),
            d.spec
        );
    }
    let _ = writeln!(s);
    let _ = writeln!(
        s,
        "**EIP-712 domains.** `DOMAIN_TYPEHASH` above; the domain separator is\n\
         `keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(name), keccak256(version), chainId,\n\
         verifyingContract))`:"
    );
    let _ = writeln!(s);
    let _ = writeln!(s, "| Contract | name | version | Primary type | |");
    let _ = writeln!(s, "|---|---|---|---|---|");
    for e in EIP712_DOMAINS {
        let _ = writeln!(
            s,
            "| `{}` | \"{}\" | \"{}\" | `{}` | {} |",
            e.contract, e.name, e.version, e.primary, e.spec
        );
    }
    let _ = writeln!(s);
    let _ = writeln!(
        s,
        "**Key-derivation labels**, client side only (`{MEMO_TS}`, `seal_core::keys`; §1.2, §4.13);\n\
         `${{…}}` is filled in at run time:"
    );
    let _ = writeln!(s);
    let _ = writeln!(s, "| KDF | Key | Salt | Info | Derives | Used by |");
    let _ = writeln!(s, "|---|---|---|---|---|---|");
    for k in KDF_LABELS {
        let used: Vec<&str> = k
            .code
            .iter()
            .map(|f| if *f == MEMO_TS { "memo.ts" } else { "Rust" })
            .collect();
        let _ = writeln!(
            s,
            "| {} | {} | {} | {} | {} | {} |",
            k.kdf,
            k.ikm,
            cell(k.salt),
            cell(k.info),
            k.derives,
            used.join(", ")
        );
    }
    let _ = writeln!(s);
    let _ = write!(s, "{SPEC_END}");
    s
}

/// `contracts/testdata/domains.json`: the values `Domains.t.sol` checks the contracts against.
pub fn vectors_json() -> String {
    let mut j = String::from("{\n");
    let tags: Vec<String> = TAGS
        .iter()
        .map(|t| format!("\"{}\": {}", t.name, t.value))
        .collect();
    let _ = writeln!(j, "  \"tags\": {{{}}},", tags.join(", "));
    let ks: Vec<String> = KECCAK_DOMAINS
        .iter()
        .map(|d| format!("\"{}\": \"{}\"", d.name, hex(&d.word0())))
        .collect();
    let _ = writeln!(j, "  \"keccak\": {{{}}},", ks.join(", "));
    let es: Vec<String> = EIP712_DOMAINS
        .iter()
        .map(|e| {
            format!(
                "\"{}\": {{\"name\": \"{}\", \"version\": \"{}\"}}",
                e.contract,
                hex(&keccak(e.name.as_bytes())),
                hex(&keccak(e.version.as_bytes()))
            )
        })
        .collect();
    let _ = writeln!(j, "  \"eip712\": {{{}}},", es.join(", "));
    let params = [
        ("P", F::ORDER_U32 as u64),
        ("DIGEST", DIGEST as u64),
        ("DEPTH", DEPTH as u64),
        ("TAG_NOTE", TAG_NOTE as u64),
        ("ASSET_LIMBS", ASSET_LIMBS as u64),
        ("ASSET_LIMB_BITS", ASSET_LIMB_BITS as u64),
        ("SHARE_LIMBS", SHARE_LIMBS as u64),
        ("SHARE_LIMB_BITS", LIMB_BITS as u64),
        ("CTX_LIMBS", CTX_LIMBS as u64),
        ("CTX_LIMB_BITS", CTX_LIMB_BITS as u64),
        ("SCOPE_LIMBS", SCOPE_LEN as u64),
        ("MODE_IDLE", MODE_IDLE as u64),
        ("MODE_AAVE", MODE_AAVE as u64),
        ("REFUND_DELAY", REFUND_DELAY),
    ];
    let ps: Vec<String> = params
        .iter()
        .map(|(k, v)| format!("\"{k}\": {v}"))
        .collect();
    let _ = writeln!(j, "  \"params\": {{{}}}", ps.join(", "));
    j.push_str("}\n");
    j
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeSet, HashSet};
    use std::fs;
    use std::path::{Path, PathBuf};

    use p3_field::PrimeCharacteristicRing;

    use crate::note::{Owner, cm1_input, nk_input, pk_input, position_id};
    use crate::pending::{PendingNote, nk_pend_input};
    use crate::statement::{CTX_TAG, SCOPE_TAG};
    use seal_air::params::{TAG_NF, TAG_NF_DUMMY, TAG_NF_PEND, TAG_PEND, TAG_PK, TAG_PRE};

    fn root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
    }

    fn read(rel: &str) -> String {
        fs::read_to_string(root().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
    }

    /// Every file under `dir` (relative to the root) with extension `ext`, recursively.
    fn files(dir: &str, ext: &str) -> Vec<PathBuf> {
        fn walk(d: &Path, ext: &str, out: &mut Vec<PathBuf>) {
            for e in fs::read_dir(d).unwrap().map(Result::unwrap) {
                let p = e.path();
                // A build directory inside the workspace (crates/target) holds no sources.
                if p.is_dir() && p.file_name().is_some_and(|n| n != "target") {
                    walk(&p, ext, out);
                } else if p.extension().is_some_and(|x| x == ext) {
                    out.push(p);
                }
            }
        }
        let mut out = Vec::new();
        walk(&root().join(dir), ext, &mut out);
        out.sort();
        out
    }

    /// `src` without `//` comments, and without `/* */` ones when `blocks` (Solidity and
    /// TypeScript; their string literals here hold neither).
    fn strip_comments(src: &str, blocks: bool) -> String {
        let mut s = String::new();
        let mut rest = src;
        while let Some(i) = rest.find("/*").filter(|_| blocks) {
            s.push_str(&rest[..i]);
            rest = rest[i..].split_once("*/").map_or("", |(_, r)| r);
        }
        s.push_str(rest);
        s.lines()
            .map(|l| l.split("//").next().unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// The string literal (delimited by `q`) that starts at `s[at..]` after whitespace, if any.
    fn literal_at(s: &str, at: usize, q: char) -> Option<&str> {
        let t = s[at..].trim_start();
        let t = t.strip_prefix(q)?;
        t.find(q).map(|e| &t[..e])
    }

    /// The literals following each occurrence of `open` in `s`, with the text before each.
    fn literals_after<'a>(s: &'a str, open: &str, q: char) -> Vec<(&'a str, &'a str)> {
        s.match_indices(open)
            .filter_map(|(i, _)| literal_at(s, i + open.len(), q).map(|l| (&s[..i], l)))
            .collect()
    }

    /// Hex literals of exactly 32 bits whose four bytes are ASCII letters or digits: a tag
    /// written in place would be one.
    fn ascii_words(s: &str) -> Vec<u32> {
        let mut out = Vec::new();
        for (i, _) in s.match_indices("0x") {
            let h: String = s[i + 2..]
                .chars()
                .take_while(|c| c.is_ascii_hexdigit() || *c == '_')
                .filter(|c| *c != '_')
                .collect();
            if h.len() != 8 {
                continue;
            }
            let v = u32::from_str_radix(&h, 16).unwrap();
            if v.to_be_bytes().iter().all(u8::is_ascii_alphanumeric) {
                out.push(v);
            }
        }
        out
    }

    /// Prefixes a protocol domain or label starts with.
    const PREFIXES: [&str; 4] = ["pq3.", "pq3/", "seal.", "seal/"];

    fn tag_values() -> BTreeSet<u32> {
        TAGS.iter().map(|t| t.value).collect()
    }

    #[test]
    fn blake3_tags_are_distinct_ascii() {
        let names: HashSet<_> = TAGS.iter().map(|t| t.name).collect();
        assert_eq!(names.len(), TAGS.len());
        assert_eq!(tag_values().len(), TAGS.len(), "two tags share a value");
        for t in TAGS {
            assert!(t.value < F::ORDER_U32, "{} ≥ p", t.name);
            assert!(t.value.to_be_bytes().iter().all(u8::is_ascii_alphanumeric));
            assert!(t.input.starts_with(&format!("{} ‖ ", t.name)));
        }
    }

    /// The native hash inputs start with the four tag bytes (the AIR's rows are checked in
    /// `seal_air::constraints::note`).
    #[test]
    fn native_inputs_begin_with_the_four_tag_bytes() {
        let d = [F::ONE; DIGEST];
        let scope = [F::TWO; SCOPE_LEN];
        let pend = PendingNote {
            asset: position_id(&[1; 20], 0),
            shares: 1,
            recipient_pk: d,
            refund_pk: d,
            rho: [F::ONE; 7],
        };
        let owner = Owner {
            pk: d,
            blind: [F::ONE; 7],
        };
        let key = [F::ONE; 8];
        let inputs = [
            (pk_input(&key), TAG_PK),
            (owner.pre_input(), TAG_PRE),
            (cm1_input(&d, &pend.asset), TAG_NOTE),
            (nk_input(TAG_NF, &key, 3, &scope), TAG_NF),
            (nk_input(TAG_NF_DUMMY, &key, 3, &scope), TAG_NF_DUMMY),
            (pend.pre_input(), TAG_PEND),
            (nk_pend_input(&d, &scope, 3), TAG_NF_PEND),
        ];
        let covered: BTreeSet<u32> = inputs.iter().map(|(_, t)| *t).collect();
        assert_eq!(covered, tag_values(), "a tag with no native input");
        for (x, t) in inputs {
            let bytes = x[..2]
                .iter()
                .flat_map(|x| (x.as_canonical_u32() as u16).to_le_bytes())
                .collect::<Vec<_>>();
            assert_eq!(bytes, t.to_be_bytes());
        }
    }

    #[test]
    fn keccak_domains_are_pairwise_distinct() {
        let w0: HashSet<_> = KECCAK_DOMAINS.iter().map(KeccakDomain::word0).collect();
        assert_eq!(w0.len(), KECCAK_DOMAINS.len(), "two domains share word 0");
        let names: HashSet<_> = KECCAK_DOMAINS.iter().map(|d| d.name).collect();
        assert_eq!(names.len(), KECCAK_DOMAINS.len());
        let ascii: HashSet<_> = KECCAK_DOMAINS.iter().map(|d| d.ascii).collect();
        assert_eq!(ascii.len(), KECCAK_DOMAINS.len());
        // Every domain hashes something after word 0, and an ASCII word 0 keeps a zero byte.
        for d in KECCAK_DOMAINS {
            assert!(d.words >= 2, "{} hashes nothing after its domain", d.name);
            if d.word0 == Word0::Ascii {
                assert!(d.ascii.len() < 32, "{} fills its word", d.name);
            }
        }
        // EIP-712: distinct names per contract; each primary type is a listed domain.
        let names: HashSet<_> = EIP712_DOMAINS.iter().map(|e| e.name).collect();
        assert_eq!(names.len(), EIP712_DOMAINS.len());
        for e in EIP712_DOMAINS {
            assert!(KECCAK_DOMAINS.iter().any(|d| d.name == e.primary));
        }
    }

    /// Infos are prefix-free on their fixed parts (so no run-time value makes one label another),
    /// and so are the salts.
    #[test]
    fn kdf_labels_are_distinct_and_prefix_free() {
        let lits = |f: fn(&KdfLabel) -> &'static str| -> BTreeSet<&'static str> {
            KDF_LABELS
                .iter()
                .map(f)
                .filter(|l| !l.is_empty() && !l.starts_with('('))
                .map(fixed_prefix)
                .collect()
        };
        for set in [lits(|k| k.info), lits(|k| k.salt)] {
            for a in &set {
                for b in &set {
                    assert!(a == b || !b.starts_with(a), "{a:?} is a prefix of {b:?}");
                }
            }
        }
        let infos: HashSet<_> = KDF_LABELS.iter().map(|k| (k.salt, k.info)).collect();
        assert_eq!(infos.len(), KDF_LABELS.len());
    }

    #[test]
    fn rust_constants_are_the_inventory() {
        let by = |n: &str| KECCAK_DOMAINS.iter().find(|d| d.name == n).unwrap().word0();
        assert_eq!(by("CTX_TAG"), CTX_TAG);
        assert_eq!(by("SCOPE_TAG"), SCOPE_TAG);
        assert_eq!(by("INTENT_DOMAIN"), keccak(INTENT_DOMAIN.as_bytes()));
        assert_eq!(by("RFQ_DOMAIN"), keccak(RFQ_DOMAIN.as_bytes()));
    }

    /// The key-derivation labels `file` uses, as their fixed parts (salts and infos).
    fn kdf_labels_of(file: &str) -> BTreeSet<&'static str> {
        KDF_LABELS
            .iter()
            .filter(|k| k.code.contains(&file))
            .flat_map(|k| [k.salt, k.info])
            .filter(|l| !l.is_empty() && !l.starts_with('('))
            .map(fixed_prefix)
            .collect()
    }

    /// Rust: every `TAG_*: u32`, every tag-like 32-bit literal, every `bytes32(b"…")` and every
    /// literal with a protocol prefix is listed: a keccak domain, or a key-derivation label of
    /// `seal_core::keys` (a format string by its text before the first `{`), and every such
    /// label with a protocol prefix is in `keys.rs`. The inventory itself is not scanned.
    #[test]
    fn rust_defines_no_unlisted_domain() {
        let me = root().join("crates/seal-core/src/domains.rs");
        let ascii: BTreeSet<&str> = KECCAK_DOMAINS
            .iter()
            .filter(|d| d.word0 == Word0::Ascii)
            .map(|d| d.ascii)
            .collect();
        let listed: BTreeSet<&str> = KECCAK_DOMAINS.iter().map(|d| d.ascii).collect();
        let kdf = kdf_labels_of(KEYS_RS);
        let mut kdf_found = BTreeSet::new();
        let (mut tags, mut b32) = (BTreeSet::new(), BTreeSet::new());
        for f in files("crates", "rs") {
            if f.canonicalize().unwrap() == me.canonicalize().unwrap() {
                continue;
            }
            let s = strip_comments(&fs::read_to_string(&f).unwrap(), false);
            for v in ascii_words(&s) {
                assert!(tag_values().contains(&v), "{f:?}: unlisted tag 0x{v:08x}");
                tags.insert(v);
            }
            for (_, l) in literals_after(&s, "bytes32(b", '"') {
                assert!(ascii.contains(l), "{f:?}: unlisted bytes32 domain {l:?}");
                b32.insert(l.to_string());
            }
            for p in PREFIXES {
                for q in ["\"", "b\""] {
                    for (i, _) in s.match_indices(&format!("{q}{p}")) {
                        let l = literal_at(&s, i + q.len() - 1, '"').unwrap();
                        let fixed = l.split('{').next().unwrap_or(l);
                        if let Some(k) = kdf.get(fixed) {
                            kdf_found.insert(*k);
                            continue;
                        }
                        assert!(listed.contains(l), "{f:?}: unlisted domain literal {l:?}");
                    }
                }
            }
            for line in s.lines().filter(|l| l.contains("const TAG_")) {
                assert!(
                    line.contains(": u32 = 0x"),
                    "{f:?}: tag not a u32 literal: {line}"
                );
            }
        }
        assert_eq!(
            tags,
            tag_values(),
            "a listed tag the Rust code does not define"
        );
        let ascii: BTreeSet<String> = ascii.into_iter().map(String::from).collect();
        assert_eq!(
            b32, ascii,
            "a listed bytes32 domain the Rust code does not define"
        );
        let prefixed: BTreeSet<&str> = kdf
            .into_iter()
            .filter(|l| PREFIXES.iter().any(|p| l.starts_with(p)))
            .collect();
        assert_eq!(
            kdf_found, prefixed,
            "a listed key-derivation label the Rust code does not use"
        );
    }

    /// Solidity (hand-written files; the generated ones are pinned by `make check-gen`):
    /// `keccak256("…")` (except selectors), `bytes32 constant … = "…"`, tag constants, tag-like
    /// literals and protocol-prefixed literals are exactly the inventory's, file by file.
    #[test]
    fn solidity_defines_exactly_the_listed_domains() {
        let mut want: BTreeSet<(String, String)> = BTreeSet::new();
        for d in KECCAK_DOMAINS {
            for f in d.sol {
                want.insert((f.to_string(), d.ascii.to_string()));
            }
        }
        want.insert(("SealPool.sol".to_string(), BATCH_TAG.to_string()));
        for e in EIP712_DOMAINS {
            let f = format!("{}.sol", e.contract);
            want.insert((f.clone(), e.name.to_string()));
            want.insert((f, e.version.to_string()));
        }
        let mut got = BTreeSet::new();
        let mut tags = BTreeSet::new();
        for f in files("seal-pool/packages/contracts/src/contracts/seal", "sol") {
            let raw = fs::read_to_string(&f).unwrap();
            let name = f.file_name().unwrap().to_str().unwrap().to_string();
            let generated = raw.lines().take(3).any(|l| l.contains("GENERATED by"));
            let s = strip_comments(&raw, true);
            for (before, l) in literals_after(&s, "keccak256(", '"') {
                if !before.trim_end().ends_with("bytes4(") {
                    got.insert((name.clone(), l.to_string()));
                }
            }
            for line in s.lines().filter(|l| l.contains("constant")) {
                if line.trim_start().starts_with("bytes32")
                    && let Some(i) = line.find("= \"")
                {
                    got.insert((name.clone(), literal_at(line, i + 1, '"').unwrap().into()));
                }
                if line.contains("constant TAG_") {
                    let v = ascii_words(line);
                    assert_eq!(v.len(), 1, "{name}: tag not a 32-bit ASCII literal: {line}");
                    tags.insert(v[0]);
                }
            }
            if !generated {
                for v in ascii_words(&s) {
                    assert!(tag_values().contains(&v), "{name}: unlisted tag 0x{v:08x}");
                }
            }
            for p in PREFIXES {
                for (i, _) in s.match_indices(&format!("\"{p}")) {
                    let l = literal_at(&s, i, '"').unwrap();
                    assert!(
                        want.contains(&(name.clone(), l.to_string())),
                        "{name}: unlisted domain literal {l:?}"
                    );
                }
            }
        }
        assert_eq!(got, want, "Solidity domains differ from the inventory");
        assert_eq!(
            tags,
            BTreeSet::from([TAG_NOTE]),
            "a tag constant in Solidity"
        );
    }

    /// The memo client: `utf8ToBytes("…")` arguments and literals starting `seal.` are exactly
    /// the inventory's labels.
    #[test]
    fn memo_client_defines_exactly_the_listed_labels() {
        let s = strip_comments(&read(MEMO_TS), true);
        let mut got = BTreeSet::new();
        for (_, l) in literals_after(&s, "utf8ToBytes(", '"') {
            got.insert(l.to_string());
        }
        for q in ['"', '`'] {
            for (i, _) in s.match_indices(&format!("{q}seal.")) {
                got.insert(literal_at(&s, i, q).unwrap().to_string());
            }
        }
        let want: BTreeSet<String> = KDF_LABELS
            .iter()
            .filter(|k| k.code.contains(&MEMO_TS))
            .flat_map(|k| [k.salt, k.info])
            .filter(|l| !l.is_empty() && !l.starts_with('('))
            .map(String::from)
            .collect();
        assert_eq!(got, want, "memo.ts labels differ from the inventory");
    }

    /// docs/SPEC.md §1.1 holds the rendered tables (`seal-stark gen-domains` writes them).
    #[test]
    fn spec_tables_are_generated() {
        let spec = read("docs/hash-based/SPEC.md");
        let a = spec.find(SPEC_BEGIN).expect("SPEC begin marker");
        let b = spec.find(SPEC_END).expect("SPEC end marker") + SPEC_END.len();
        assert!(
            spec[a..b] == spec_tables(),
            "docs/hash-based/SPEC.md §1.1 is stale: run `just generate-verifiers`"
        );
    }

    #[test]
    fn vectors_are_generated() {
        assert!(
            read("seal-pool/packages/contracts/test/fixtures/seal/domains.json") == vectors_json(),
            "test/fixtures/seal/domains.json is stale: run `just generate-verifiers`"
        );
    }
}
