//! The off-chain 1,502-byte envelope committed in the action context (SPEC §4.13).

use anyhow::{Result, bail};

use crate::codec::{hex, keccak, opt_word, unhex};

/// Size of the sealed envelope shared with `clients/memo`.
pub const MEMO_BYTES: usize = 1502;

/// `memo` checked for its size.
pub fn check(memo: Vec<u8>) -> Result<Vec<u8>> {
    if memo.len() != MEMO_BYTES {
        bail!("a memo is exactly {MEMO_BYTES} bytes, not {}", memo.len());
    }
    Ok(memo)
}

/// `memoHash = keccak256(memo)`.
pub fn memo_hash(memo: &[u8]) -> [u8; 32] {
    keccak(memo)
}

/// The memo and `memoHash` of a witness: `memo` (hex, exactly [`MEMO_BYTES`]) binds its
/// keccak256; otherwise `memoHash` (hex, default zero) is bound as given. Not both.
pub fn from_witness(memo: Option<&str>, hash: Option<&str>) -> Result<(Option<Vec<u8>>, [u8; 32])> {
    match (memo, hash) {
        (Some(_), Some(_)) => bail!("memo binds its own hash: give memo or memoHash, not both"),
        (Some(m), None) => {
            let m = check(unhex(m)?)?;
            let h = memo_hash(&m);
            Ok((Some(m), h))
        }
        (None, h) => Ok((None, opt_word(h)?)),
    }
}

/// The JSON line of a proof file that carries the memo beside the proof (off chain), or "".
pub fn json_line(memo: Option<&[u8]>) -> String {
    memo.map(|m| format!("  \"memo\": \"{}\",\n", hex(m)))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memo_or_hash() {
        let m = format!("0x{}", "ab".repeat(MEMO_BYTES));
        let (memo, h) = from_witness(Some(&m), None).unwrap();
        assert_eq!(h, keccak(&[0xab; MEMO_BYTES]));
        assert_eq!(memo.unwrap().len(), MEMO_BYTES);
        assert!(from_witness(Some("0xab"), None).is_err());
        assert!(from_witness(Some(&m), Some("0x01")).is_err());
        assert_eq!(
            from_witness(None, Some("0x01")).unwrap(),
            (None, opt_word(Some("0x01")).unwrap())
        );
        assert_eq!(from_witness(None, None).unwrap().1, [0; 32]);
    }
}
