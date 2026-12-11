//! The 24 recovery words (docs/hash-based/SPEC.md §1.2): fresh words, and the words read from the
//! app's recovery PDF or a text file. Normalisation and every key derive in `seal_core::keys`.

use anyhow::{Context, Result, anyhow, ensure};
use seal_core::keys::{bip39_seed, normalize_phrase, phrase_from_entropy, root_key};
use zeroize::Zeroizing;

use crate::util::random_bytes;

/// The wallet's storage key in seal-pool-mono's labels (`K("seal.root|vault")`, KEYS.md §2):
/// it encrypts an exported copy of the CLI's wallet.
pub const LABEL_VAULT: &str = "seal.root|vault";

/// Fresh words from 32 bytes of OS randomness.
pub fn new_phrase() -> Zeroizing<String> {
    let entropy = Zeroizing::new(random_bytes::<32>());
    Zeroizing::new(phrase_from_entropy(&entropy))
}

/// The canonical spelling of `text`, or why it is not 24 words with a valid checksum.
pub fn normalize(text: &str) -> Result<Zeroizing<String>> {
    normalize_phrase(text)
        .map(Zeroizing::new)
        .map_err(|e| anyhow!("{e}: enter your 24 recovery words"))
}

/// The vault key of the words.
pub fn vault_key(words: &str) -> Result<Zeroizing<[u8; 32]>> {
    let seed = Zeroizing::new(bip39_seed(words).map_err(|e| anyhow!("{e}"))?);
    Ok(Zeroizing::new(root_key(&seed, LABEL_VAULT)))
}

/// The words of the app's recovery PDF (a plain-text attachment), or of a text file holding them.
pub fn read_recovery_text(text: &str) -> Result<Zeroizing<String>> {
    ensure!(text.len() <= 200_000, "This isn't a SEAL recovery file.");
    if !text.starts_with("%PDF-") {
        ensure!(
            !text.contains(['<', '>', '{', '}']),
            "Choose the recovery PDF or enter the words."
        );
        return normalize(text);
    }
    let mut words = None;
    for (dict, rest) in text
        .match_indices("<< /Type /EmbeddedFile /Subtype /text#2Fplain ")
        .map(|(i, _)| &text[i..])
        .filter_map(|object| object.split_once("\nstream\n"))
    {
        let length: usize = dict
            .rsplit_once(" /Length ")
            .and_then(|(_, n)| n.strip_suffix(" >>"))
            .and_then(|n| n.parse().ok())
            .context("Invalid recovery attachment length")?;
        let data = rest
            .get(..length)
            .context("Incomplete recovery attachment")?;
        ensure!(
            rest[length..].starts_with("\nendstream"),
            "Invalid recovery attachment"
        );
        ensure!(words.is_none(), "Ambiguous recovery PDF");
        words = Some(normalize(data)?);
    }
    words.context("Choose the original recovery PDF with its words attached.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_words_read_back_and_numbered_printouts_are_accepted() {
        let words = new_phrase();
        assert_eq!(*normalize(&words).unwrap(), *words);
        let numbered: String = words
            .split(' ')
            .enumerate()
            .map(|(i, w)| format!("{}. {w}\n", i + 1))
            .collect();
        assert_eq!(*read_recovery_text(&numbered).unwrap(), *words);
        assert!(read_recovery_text("abandon abandon").is_err());
        assert!(read_recovery_text("{\"format\":1}").is_err());
    }
}
