//! Poppler bbox compatibility. PDF.js and Poppler remain the rendering engines.
use crate::{error, files::stopped, text::whitespace, Result};
use quick_xml::{events::Event, Reader};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{atomic::AtomicBool, OnceLock},
};

pub const MAX_PAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_WORDS: usize = 100_000;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Word<Rect = [f64; 4]> {
    pub text: Vec<u16>,
    pub rect: Rect,
    pub line: usize,
    pub block: usize,
}
#[derive(Debug)]
pub struct Page {
    pub width: f64,
    pub height: f64,
    pub words: Vec<Word>,
}
#[derive(Debug, PartialEq)]
pub struct Block<Rect = [f64; 4]> {
    pub text: Vec<u16>,
    pub rects: Vec<Rect>,
}
#[derive(Default)]
struct Node {
    name: String,
    attrs: HashMap<String, String>,
    children: Vec<Node>,
    text: String,
}
impl Node {
    fn objects<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Node> {
        self.children
            .iter()
            .filter(move |n| n.name == name && (!n.attrs.is_empty() || !n.children.is_empty()))
    }
    fn one(&self, name: &str) -> Option<&Node> {
        let mut matching = self.children.iter().filter(|n| n.name == name);
        let first = matching.next()?;
        if matching.next().is_some() {
            None
        } else {
            Some(first)
        }
    }
}
fn trim(units: &[u16]) -> &[u16] {
    let start = units
        .iter()
        .position(|n| !whitespace(*n))
        .unwrap_or(units.len());
    let end = units
        .iter()
        .rposition(|n| !whitespace(*n))
        .map_or(start, |i| i + 1);
    &units[start..end]
}
// fast-xml-parser's current XML-only entity policy intentionally leaves legal
// numeric/HTML references literal, but removes prohibited XML character references.
fn entities(input: &str, xml11: bool) -> String {
    let mut output = String::with_capacity(input.len());
    let mut offset = 0;
    while offset < input.len() {
        let rest = &input[offset..];
        if !rest.starts_with('&') {
            let ch = rest.chars().next().unwrap();
            output.push(ch);
            offset += ch.len_utf8();
            continue;
        }
        let Some(end) = rest.find(';').filter(|end| *end <= 33) else {
            output.push('&');
            offset += 1;
            continue;
        };
        let token = &rest[1..end];
        let value = match token {
            "amp" => Some("&"),
            "lt" => Some("<"),
            "gt" => Some(">"),
            "quot" => Some("\""),
            "apos" => Some("'"),
            _ => None,
        };
        let prohibited = if let Some(raw) = token.strip_prefix('#') {
            let (radix, digits) = if raw.starts_with(['x', 'X']) {
                (16, &raw[1..])
            } else {
                (10, raw)
            };
            let digits = digits.trim_start();
            let digits = digits.strip_prefix('+').unwrap_or(digits);
            let count = digits.chars().take_while(|c| c.is_digit(radix)).count();
            let cp = if count > 0 {
                u32::from_str_radix(&digits[..count], radix).ok()
            } else {
                None
            };
            cp.is_some_and(|cp| {
                cp == 0
                    || (0xd800..=0xdfff).contains(&cp)
                    || (!xml11 && (1..=31).contains(&cp) && ![9, 10, 13].contains(&cp))
            })
        } else {
            false
        };
        if let Some(value) = value {
            output.push_str(value);
            offset += end + 1;
        } else if prohibited {
            offset += end + 1;
        } else {
            output.push('&');
            offset += 1;
        }
    }
    output
}
fn number(value: Option<&String>) -> f64 {
    let Some(value) = value else {
        return f64::NAN;
    };
    let units: Vec<_> = value.encode_utf16().collect();
    let value = String::from_utf16_lossy(trim(&units));
    if value.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = value.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    value.parse().unwrap_or(f64::NAN)
}
fn xml(input: &str, cancel: &AtomicBool) -> Result<Node> {
    static UNSAFE: OnceLock<regex::Regex> = OnceLock::new();
    static DOCTYPE: OnceLock<regex::Regex> = OnceLock::new();
    if input.len() > MAX_PAGE_BYTES
        || UNSAFE
            .get_or_init(|| regex::Regex::new(r"(?i)<!ENTITY|<!DOCTYPE[^>]*\[").unwrap())
            .is_match(input)
    {
        return Err(error("pdf_page_text_limit"));
    }
    let normalized = input.replace("\r\n", "\n").replace('\r', "\n");
    let input = DOCTYPE
        .get_or_init(|| regex::Regex::new(r"(?i)<!DOCTYPE[^>]*>").unwrap())
        .replace_all(&normalized, "");
    let mut reader = Reader::from_str(&input);
    reader.config_mut().trim_text(false);
    let mut stack = vec![Node::default()];
    let mut xml11 = false;
    loop {
        stopped(cancel)?;
        match reader.read_event().map_err(|_| error("pdf_page_invalid"))? {
            Event::Decl(decl) => {
                xml11 = decl
                    .version()
                    .map(|v| v.as_ref() == b"1.1")
                    .unwrap_or(false);
            }
            Event::Start(e) | Event::Empty(e) => {
                let mut node = Node {
                    name: String::from_utf8_lossy(e.name().as_ref()).into_owned(),
                    ..Node::default()
                };
                for attr in e.attributes() {
                    let attr = attr.map_err(|_| error("pdf_page_invalid"))?;
                    node.attrs.insert(
                        String::from_utf8_lossy(attr.key.as_ref()).into_owned(),
                        entities(&String::from_utf8_lossy(&attr.value), xml11),
                    );
                }
                if input
                    .as_bytes()
                    .get(reader.buffer_position().saturating_sub(2) as usize)
                    == Some(&b'/')
                {
                    stack.last_mut().unwrap().children.push(node);
                } else {
                    if stack.len() >= 256 {
                        return Err(error("pdf_page_invalid"));
                    }
                    stack.push(node);
                }
            }
            Event::End(_) => {
                if stack.len() < 2 {
                    return Err(error("pdf_page_invalid"));
                }
                let node = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(node);
            }
            Event::Text(text) => stack
                .last_mut()
                .unwrap()
                .text
                .push_str(&entities(&String::from_utf8_lossy(text.as_ref()), xml11)),
            Event::CData(text) => stack
                .last_mut()
                .unwrap()
                .text
                .push_str(&String::from_utf8_lossy(text.as_ref())),
            Event::Eof => break,
            _ => {}
        }
    }
    if stack.len() != 1 {
        return Err(error("pdf_page_invalid"));
    }
    Ok(stack.pop().unwrap())
}
pub fn parse(input: &str, cancel: &AtomicBool) -> Result<Page> {
    let root = xml(input, cancel)?;
    let doc = root
        .one("html")
        .and_then(|h| h.one("body"))
        .and_then(|b| b.one("doc"))
        .or_else(|| root.one("doc"))
        .ok_or_else(|| error("pdf_page_invalid"))?;
    let mut pages = doc.objects("page");
    let page = pages.next().ok_or_else(|| error("pdf_page_invalid"))?;
    if pages.next().is_some() {
        return Err(error("pdf_page_invalid"));
    }
    let width = number(page.attrs.get("width"));
    let height = number(page.attrs.get("height"));
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return Err(error("pdf_page_invalid"));
    }
    let mut words = Vec::new();
    let mut block_index = 0;
    let mut line_index = 0;
    for flow in page.objects("flow") {
        for block in flow.objects("block") {
            for line in block.objects("line") {
                for word in line.objects("word") {
                    stopped(cancel)?;
                    let text: Vec<_> = word.text.encode_utf16().collect();
                    if trim(&text).is_empty() {
                        continue;
                    }
                    let [x1, y1, x2, y2] =
                        ["xMin", "yMin", "xMax", "yMax"].map(|key| number(word.attrs.get(key)));
                    if ![x1, y1, x2, y2].iter().all(|v| v.is_finite()) || x2 < x1 || y2 < y1 {
                        return Err(error("pdf_page_invalid"));
                    }
                    let x = if x1 <= 0.0 {
                        0.0
                    } else {
                        (x1 / width).min(1.0)
                    };
                    let y = if y1 <= 0.0 {
                        0.0
                    } else {
                        (y1 / height).min(1.0)
                    };
                    let w = ((x2 / width).min(1.0) - x).max(0.0);
                    let h = ((y2 / height).min(1.0) - y).max(0.0);
                    if w == 0.0 || h == 0.0 {
                        continue;
                    }
                    words.push(Word {
                        text,
                        rect: [x, y, w, h],
                        line: line_index,
                        block: block_index,
                    });
                    if words.len() > MAX_WORDS {
                        return Err(error("pdf_page_text_limit"));
                    }
                }
                line_index += 1;
            }
            block_index += 1;
        }
    }
    Ok(Page {
        width,
        height,
        words,
    })
}
fn flush<Rect>(text: &mut Vec<u16>, rects: &mut Vec<Rect>, blocks: &mut Vec<Block<Rect>>) {
    let trimmed = trim(text);
    if !trimmed.is_empty() {
        blocks.push(Block {
            text: trimmed.to_vec(),
            rects: std::mem::take(rects),
        });
    }
    text.clear();
    rects.clear();
}
/// Match /[\s\S]{1,1800}/gu pieces but retain UTF-16 length checks, including
/// their legacy behavior for astral characters and the separator added afterwards.
pub fn blocks<Rect: Copy>(words: &[Word<Rect>], cancel: &AtomicBool) -> Result<Vec<Block<Rect>>> {
    if words.len() > MAX_WORDS {
        return Err(error("pdf_page_text_limit"));
    }
    let mut blocks = Vec::new();
    let mut text = Vec::new();
    let mut rects = Vec::new();
    let mut previous: Option<&Word<Rect>> = None;
    for word in words {
        stopped(cancel)?;
        if !text.is_empty()
            && (text.len() + word.text.len() > 1800
                || previous.is_some_and(|p| p.block != word.block))
        {
            flush(&mut text, &mut rects, &mut blocks);
        }
        let mut start = 0;
        while start < word.text.len() {
            let mut end = start;
            let mut scalars = 0;
            while end < word.text.len() && scalars < 1800 {
                let pair = (0xd800..=0xdbff).contains(&word.text[end])
                    && word
                        .text
                        .get(end + 1)
                        .is_some_and(|u| (0xdc00..=0xdfff).contains(u));
                end += if pair { 2 } else { 1 };
                scalars += 1;
            }
            if text.len() + end - start > 1800 {
                flush(&mut text, &mut rects, &mut blocks);
            }
            if !text.is_empty() {
                text.push(if previous.is_some_and(|p| p.line == word.line) {
                    32
                } else {
                    10
                });
            }
            text.extend_from_slice(&word.text[start..end]);
            rects.push(word.rect);
            start = end;
        }
        previous = Some(word);
    }
    flush(&mut text, &mut rects, &mut blocks);
    Ok(blocks)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn xml(words: &str) -> String {
        format!("<doc><page width=\"200\" height=\"100\"><flow><block><line>{words}</line></block></flow></page></doc>")
    }
    fn word(text: &str) -> String {
        format!("<word xMin=\"20\" yMin=\"10\" xMax=\"40\" yMax=\"20\">{text}</word>")
    }
    #[test]
    fn entities_coordinates_and_text_are_compatible() {
        let p = parse(
            &xml(&word("中文😀 &amp; &nbsp; &#x1F600; &#xD800; a\r\nb")),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(
            String::from_utf16_lossy(&p.words[0].text),
            "中文😀 & &nbsp; &#x1F600;  a\nb"
        );
        assert_eq!(p.words[0].rect, [0.1, 0.1, 0.1, 0.1]);
    }
    #[test]
    fn surrogate_piece_lengths_match_javascript() {
        let w = Word {
            text: "😀".repeat(1801).encode_utf16().collect(),
            rect: [0.0, 0.0, 1.0, 1.0],
            line: 0,
            block: 0,
        };
        let b = blocks(&[w], &AtomicBool::new(false)).unwrap();
        assert_eq!(
            b.iter().map(|b| b.text.len()).collect::<Vec<_>>(),
            vec![3600, 2]
        );
    }
    #[test]
    fn unsafe_multiple_and_large_pages_fail() {
        let c = AtomicBool::new(false);
        for s in [
            format!("<!DOCTYPE html [<!ENTITY a 'x'>]>{}", xml(&word("x"))),
            "x".repeat(MAX_PAGE_BYTES + 1),
        ] {
            assert_eq!(parse(&s, &c).unwrap_err().code, "pdf_page_text_limit");
        }
        assert!(parse(
            "<doc><page width=\"1\" height=\"1\"/><page width=\"1\" height=\"1\"/></doc>",
            &c
        )
        .is_err());
        assert!(parse(&xml(&word("x")), &AtomicBool::new(true)).is_err());
    }
}
