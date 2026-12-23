//! Exact units for human inputs in the CLI.
use std::time::Duration;

/// Positive human token amounts. Reject sub-unit precision, signs, spaces
/// and scientific notation. There is no floating point or rounding here.
pub(super) fn parse(input: &str, decimals: u32) -> Option<u128> {
    let scale = 10u128.checked_pow(decimals)?;
    let (whole, fraction) = match input.split_once('.') {
        Some((_, "")) => return None,
        Some(parts) => parts,
        None => (input, ""),
    };
    if whole.is_empty()
        || fraction.len() > decimals as usize
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let tail = if fraction.is_empty() {
        0
    } else {
        fraction.parse::<u128>().ok()? * 10u128.pow(decimals - fraction.len() as u32)
    };
    whole
        .parse::<u128>()
        .ok()
        .and_then(|n| n.checked_mul(scale))
        .and_then(|n| n.checked_add(tail))
        .filter(|n| *n > 0)
}

pub(super) fn format(value: u128, decimals: u32) -> String {
    let scale = 10u128.pow(decimals);
    if decimals == 0 {
        return value.to_string();
    }
    let mut fraction = format!("{:0width$}", value % scale, width = decimals as usize);
    while fraction.len() > 2 && fraction.ends_with('0') {
        fraction.pop();
    }
    format!("{}.{fraction}", value / scale)
}

pub(super) fn duration(text: &str) -> Result<Duration, &'static str> {
    let invalid = "expected a positive duration such as 90s, 5m, 1h or 7d";
    let scale = match text.as_bytes().last() {
        Some(b's') => 1,
        Some(b'm') => 60,
        Some(b'h') => 3600,
        Some(b'd') => 86400,
        _ => return Err(invalid),
    };
    let digits = &text[..text.len() - 1];
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid);
    }
    digits
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(scale))
        .filter(|&n| n > 0)
        .map(Duration::from_secs)
        .ok_or(invalid)
}
