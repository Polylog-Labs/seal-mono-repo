//! A wallet's notes (docs/SPEC.md §1, §4.1): positions, note files (a key with one
//! precommitment, and once funded, the note it opens) and the inputs a proof spends.

use std::fmt::Write as _;

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeField32;
use rand::rngs::StdRng;
use seal_air::params::{BLIND_LEN, SK_LEN};
use serde::Deserialize;

use crate::codec::{addr_word, digest, digest_hex, digest_word, fe_list, hex, word};
use crate::membership::Merkle;
use seal_core::F;
use seal_core::hash::Digest;
use seal_core::note::{Asset, Owner, Sk, commitment, nullifier, pk, position_id, random_sk};
use seal_core::pending::{PendingNote, RHO_LEN};
use seal_core::statement::Scope;

/// A SealPool position: `token | mode << 160` (SPEC §4.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    pub token: [u8; 20],
    pub mode: u8,
}

impl Position {
    pub fn parse(s: &str) -> Result<Self> {
        let w = word(s)?;
        if w[..11].iter().any(|b| *b != 0) || w[11] > 1 {
            bail!("position id {s}: bits above 160 must be the mode (0 or 1)");
        }
        Ok(Position {
            token: w[12..].try_into().expect("20 bytes"),
            mode: w[11],
        })
    }

    pub fn word(&self) -> [u8; 32] {
        let mut w = addr_word(&self.token);
        w[11] = self.mode;
        w
    }

    pub fn asset(&self) -> Asset {
        position_id(&self.token, self.mode)
    }
}

/// A key with one precommitment, and once funded, the note it opens: the flat JSON file of
/// `seal-stark note`, `seal-stark pending` and `seal-stark deposit`, and an input of a JSON witness. Keep it
/// secret: `sk` spends.
#[derive(Clone, Debug)]
pub struct NoteFile {
    pub sk: Sk,
    pub owner: Owner,
    pub note: Option<(Position, u128)>,
    /// A reclaimable note's opening (SPEC §1.7); `owner` is then unused.
    pub pending: Option<PendingOpening>,
    /// The deposit hint of a precommitment derived from the recovery words (SPEC §4.13), for
    /// the deposit that funds it.
    pub deposit_hint: Option<[u8; 32]>,
}

/// The parts of a pending note both parties hold: its two keys and `rho`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PendingOpening {
    pub recipient_pk: Digest,
    pub refund_pk: Digest,
    pub rho: [F; RHO_LEN],
}

impl PendingOpening {
    pub fn note(&self, asset: Asset, shares: u128) -> PendingNote {
        PendingNote {
            asset,
            shares,
            recipient_pk: self.recipient_pk,
            refund_pk: self.refund_pk,
            rho: self.rho,
        }
    }

    pub fn pre(&self) -> Digest {
        self.note([F::default(); 6], 0).pre()
    }
}

/// The JSON form of a [`NoteFile`]: `sk`, `blind` and `rho` as canonical field elements,
/// `position`, `pk`, `recipientPk`, `refundPk`, `pre` and `cm` as hex, `shares` as a decimal
/// string. `pk`, `pre` and `cm` are derived, and checked when present.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NoteJson {
    pub sk: [u32; SK_LEN],
    pub blind: [u32; BLIND_LEN],
    pub pk: Option<String>,
    pub recipient_pk: Option<String>,
    pub refund_pk: Option<String>,
    pub rho: Option<[u32; RHO_LEN]>,
    pub position: Option<String>,
    pub shares: Option<String>,
    pub pre: Option<String>,
    pub cm: Option<String>,
    pub deposit_hint: Option<String>,
}

/// `N` canonical field elements.
fn elems<const N: usize>(xs: [u32; N], key: &str) -> Result<[F; N]> {
    if xs.iter().any(|&x| x >= F::ORDER_U32) {
        bail!("{key}: non-canonical element");
    }
    Ok(xs.map(F::new))
}

impl NoteFile {
    /// A fresh precommitment of `sk` (a fresh key from `rng` when `None`), without a note.
    pub fn random(rng: &mut StdRng, sk: Option<Sk>) -> Self {
        let sk = sk.unwrap_or_else(|| random_sk(rng));
        NoteFile {
            sk,
            owner: Owner::new(pk(&sk), rng),
            note: None,
            pending: None,
            deposit_hint: None,
        }
    }

    /// The note file of its JSON form; `pk`, `pre` and `cm`, when present, must match.
    pub fn from_json(j: &NoteJson) -> Result<Self> {
        let sk = elems(j.sk, "sk")?;
        let blind = elems(j.blind, "blind")?;
        let owner = Owner { pk: pk(&sk), blind };
        let note = match (&j.position, &j.shares) {
            (Some(p), Some(s)) => Some((Position::parse(p)?, s.parse::<u128>().context("shares")?)),
            (None, None) => None,
            _ => bail!("a note needs both position and shares"),
        };
        let pending = match (&j.recipient_pk, &j.refund_pk, j.rho) {
            (Some(r), Some(f), Some(rho)) => Some(PendingOpening {
                recipient_pk: digest(r)?,
                refund_pk: digest(f)?,
                rho: elems(rho, "rho")?,
            }),
            (None, None, None) => None,
            _ => bail!("a pending note needs recipientPk, refundPk and rho"),
        };
        let f = NoteFile {
            sk,
            owner,
            note,
            pending,
            deposit_hint: j.deposit_hint.as_deref().map(word).transpose()?,
        };
        if let Some(k) = &j.pk
            && word(k)? != digest_word(&pk(&sk))
        {
            bail!("pk does not match sk");
        }
        if let Some(pre) = &j.pre
            && word(pre)? != digest_word(&f.pre())
        {
            bail!("pre does not match sk and blind");
        }
        if let Some(cm) = &j.cm
            && f.cm().map(|c| digest_word(&c)) != Some(word(cm)?)
        {
            bail!("cm does not match the note");
        }
        Ok(f)
    }

    /// The note file of a JSON text.
    pub fn parse(s: &str) -> Result<Self> {
        Self::from_json(&serde_json::from_str(s).context("note file JSON")?)
    }

    /// The precommitment: `pendPre` for a pending note, the owner's `pre` otherwise.
    pub fn pre(&self) -> Digest {
        match &self.pending {
            Some(o) => o.pre(),
            None => self.owner.pre(),
        }
    }

    pub fn cm(&self) -> Option<Digest> {
        self.note
            .map(|(p, s)| commitment(&self.pre(), &p.asset(), s))
    }

    pub fn json(&self) -> String {
        let mut j = String::from("{\n");
        let _ = writeln!(j, "  \"sk\": [{}],", fe_list(&self.sk));
        let _ = writeln!(j, "  \"blind\": [{}],", fe_list(&self.owner.blind));
        let _ = writeln!(j, "  \"pk\": \"{}\",", digest_hex(&pk(&self.sk)));
        if let Some(o) = &self.pending {
            let _ = writeln!(j, "  \"recipientPk\": \"{}\",", digest_hex(&o.recipient_pk));
            let _ = writeln!(j, "  \"refundPk\": \"{}\",", digest_hex(&o.refund_pk));
            let _ = writeln!(j, "  \"rho\": [{}],", fe_list(&o.rho));
        }
        if let Some((p, s)) = self.note {
            let _ = writeln!(j, "  \"position\": \"{}\",", hex(&p.word()));
            let _ = writeln!(j, "  \"shares\": \"{s}\",");
            let _ = writeln!(
                j,
                "  \"cm\": \"{}\",",
                digest_hex(&self.cm().expect("note"))
            );
        }
        if let Some(h) = &self.deposit_hint {
            let _ = writeln!(j, "  \"depositHint\": \"{}\",", hex(h));
        }
        let _ = writeln!(j, "  \"pre\": \"{}\"", digest_hex(&self.pre()));
        j.push_str("}\n");
        j
    }
}

/// One input spent by a proof: its key, opening, position and leaf index.
#[derive(Clone, Copy)]
pub struct Spend {
    pub sk: Sk,
    pub owner: Owner,
    pub pos: Position,
    pub shares: u128,
    pub index: u32,
    /// A pending note, claimed or refunded by `sk` (SPEC §1.7).
    pub pending: Option<PendingOpening>,
}

impl Spend {
    /// The input of note file `f` at leaf `index` of the pool's `leaves`. The index is given,
    /// never searched for: two deposits of one amount through one deposit address insert one
    /// commitment at two leaves, separate notes with separate nullifiers.
    pub fn from_file(f: &NoteFile, index: u32, leaves: &[Digest]) -> Result<Self> {
        Self::checked(f, index, |cm| leaves.get(index as usize) == Some(cm))
    }

    /// The input of note file `f` at leaf `index` of `pool`: the leaf holds its commitment
    /// under the pool's root.
    pub fn under(f: &NoteFile, index: u32, pool: &impl Merkle) -> Result<Self> {
        Self::checked(f, index, |cm| pool.holds(index, cm))
    }

    fn checked(f: &NoteFile, index: u32, holds: impl FnOnce(&Digest) -> bool) -> Result<Self> {
        let (pos, shares) = f
            .note
            .ok_or_else(|| anyhow!("the note file has no position and shares (run deposit)"))?;
        let cm = f.cm().expect("note");
        if !holds(&cm) {
            bail!("note {} is not at leaf {index}", digest_hex(&cm));
        }
        Ok(Spend {
            sk: f.sk,
            owner: f.owner,
            pos,
            shares,
            index,
            pending: f.pending,
        })
    }

    /// The nullifier this input publishes in the pool of `scope` (SPEC §1.5, §1.7).
    pub fn nullifier(&self, scope: &Scope) -> Digest {
        match &self.pending {
            Some(o) => o
                .note(self.pos.asset(), self.shares)
                .nullifier(scope, self.index),
            None => {
                let cm = commitment(&self.owner.pre(), &self.pos.asset(), self.shares);
                nullifier(&self.sk, &cm, self.index, scope)
            }
        }
    }

    /// The inputs of `files` at leaves `indices` of `pool`, one index per file.
    pub fn all(files: &[NoteFile], indices: &[u32], pool: &impl Merkle) -> Result<Vec<Self>> {
        if files.len() != indices.len() {
            bail!("give one leaf index per input note");
        }
        files
            .iter()
            .zip(indices)
            .map(|(f, &i)| Spend::under(f, i, pool))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::RngExt;

    /// Position words (`token | mode << 160`).
    #[test]
    fn position_words() {
        let mut token = [0u8; 20];
        token[19] = 0xab;
        let p = Position { token, mode: 1 };
        assert_eq!(
            hex(&p.word()),
            format!("0x{}01{}ab", "00".repeat(11), "00".repeat(19))
        );
        assert_eq!(Position::parse(&hex(&p.word())).unwrap(), p);
        let mut w = p.word();
        w[11] = 2;
        assert!(Position::parse(&hex(&w)).is_err());
    }

    /// A position's word parses back to it, and its asset limbs are `position_id`'s.
    #[test]
    fn position_words_round_trip() {
        let mut rng = crate::tests_rng::seeded(0x5eed_0044);
        for _ in 0..500 {
            let p = Position {
                token: rng.random(),
                mode: rng.random_range(0..2),
            };
            assert_eq!(Position::parse(&hex(&p.word())).unwrap(), p);
            assert_eq!(p.asset(), position_id(&p.token, p.mode));
        }
    }

    /// A note file reads back what it writes; a wrong `pre` or `cm` is refused.
    #[test]
    fn note_file_round_trip() {
        let mut rng = crate::tests_rng::seeded(3);
        let mut f = NoteFile::random(&mut rng, None);
        f.note = Some((
            Position {
                token: [7; 20],
                mode: 0,
            },
            1234,
        ));
        let g = NoteFile::parse(&f.json()).unwrap();
        assert_eq!((g.sk, g.owner, g.note), (f.sk, f.owner, f.note));
        let other = NoteFile::random(&mut rng, None);
        // A pending opening round-trips too, and its cm uses pendPre.
        let p = NoteFile {
            pending: Some(PendingOpening {
                recipient_pk: pk(&f.sk),
                refund_pk: pk(&other.sk),
                rho: [F::new(5); RHO_LEN],
            }),
            ..f.clone()
        };
        let q = NoteFile::parse(&p.json()).unwrap();
        assert_eq!((q.pending, q.cm()), (p.pending, p.cm()));
        assert_ne!(p.cm(), f.cm());
        let bad_pre = f
            .json()
            .replace(&digest_hex(&f.owner.pre()), &digest_hex(&other.owner.pre()));
        assert!(NoteFile::parse(&bad_pre).is_err());
        let bad_cm = f.json().replace("\"1234\"", "\"1235\"");
        assert!(NoteFile::parse(&bad_cm).is_err());
    }
}
