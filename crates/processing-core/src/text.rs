use crate::{error, Result};
use serde::{Deserialize, Serialize};

/// JavaScript trim's exact whitespace set, rather than Rust's Unicode White_Space.
pub fn whitespace(c: u16) -> bool {
    matches!(c, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028..=0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
}

/// Offsets stay UTF-16, including a boundary through a surrogate pair. The host
/// slices the original text: JSON/Rust strings must never replace lone surrogates.
pub fn split_text(text: &[u16], maximum: usize) -> Result<Vec<Span>> {
    if maximum == 0 || maximum > 1_000_000 {
        return Err(error("invalid_chunk_size"));
    }
    let mut result = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let mut end = (start + maximum).min(text.len());
        if end < text.len() {
            // Only the rightmost boundary in the second half can win.
            // The final possible ". " starts at end and reads one unit ahead.
            for i in (start + maximum / 2 + 1..=end).rev() {
                if text[i] == 10
                    || text[i] == 0x3002
                    || (text[i] == 46 && text.get(i + 1) == Some(&32))
                {
                    end = i + 1;
                    break;
                }
            }
        }
        let mut left = start;
        let mut right = end;
        while left < right && whitespace(text[left]) {
            left += 1;
        }
        while right > left && whitespace(text[right - 1]) {
            right -= 1;
        }
        if left < right {
            result.push(Span {
                start: left,
                end: right,
            });
        }
        start = end;
    }
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn surrogate_boundaries_are_not_reencoded() {
        let s: Vec<_> = "a😀b".encode_utf16().collect();
        assert_eq!(
            split_text(&s, 2).unwrap(),
            vec![Span { start: 0, end: 2 }, Span { start: 2, end: 4 }]
        );
    }
    #[test]
    fn trim_matches_ecmascript() {
        let s: Vec<_> = "\u{feff}\u{0085}中\r\n".encode_utf16().collect();
        assert_eq!(
            split_text(&s, 1800).unwrap(),
            vec![Span { start: 1, end: 3 }]
        );
    }
    #[test]
    fn lookahead_retains_punctuation() {
        let s: Vec<_> = "abcde. fg".encode_utf16().collect();
        assert_eq!(
            split_text(&s, 5).unwrap(),
            vec![Span { start: 0, end: 6 }, Span { start: 7, end: 9 }]
        );
    }
}
