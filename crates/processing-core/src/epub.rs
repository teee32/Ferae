use crate::{
    error,
    files::{input_path, stopped},
    text::{split_text, whitespace},
    Result,
};
use quick_xml::{events::Event, Reader};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::atomic::AtomicBool,
};
#[derive(Clone, Default)]
struct Node {
    name: String,
    attrs: HashMap<String, String>,
    children: Vec<Node>,
    text: Option<String>,
}
fn local(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}
fn xml(bytes: &[u8]) -> Result<Node> {
    let input = String::from_utf8_lossy(bytes)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    if input.contains("<!ENTITY")
        || input.contains("<!DOCTYPE")
            && input
                .split("<!DOCTYPE")
                .skip(1)
                .any(|x| x.split('>').next().unwrap_or("").contains('['))
    {
        return Err(error("invalid_archive"));
    }
    let mut reader = Reader::from_str(&input);
    reader.config_mut().trim_text(false);
    let mut stack = vec![Node::default()];
    loop {
        match reader.read_event().map_err(|_| error("invalid_archive"))? {
            Event::Start(e) | Event::Empty(e) => {
                let mut n = Node {
                    name: String::from_utf8_lossy(e.name().as_ref()).into_owned(),
                    ..Node::default()
                };
                for a in e.attributes() {
                    let a = a.map_err(|_| error("invalid_archive"))?;
                    n.attrs.insert(
                        String::from_utf8_lossy(a.key.as_ref()).into_owned(),
                        html_escape::decode_html_entities(&String::from_utf8_lossy(&a.value))
                            .into_owned(),
                    );
                }
                // Empty events do not push an open element.
                let empty = input
                    .as_bytes()
                    .get(reader.buffer_position().saturating_sub(2) as usize)
                    == Some(&b'/');
                if empty {
                    stack.last_mut().unwrap().children.push(n);
                } else {
                    if stack.len() >= 256 {
                        return Err(error("structure_hierarchy"));
                    }
                    stack.push(n);
                }
            }
            Event::End(_) => {
                if stack.len() < 2 {
                    return Err(error("invalid_archive"));
                }
                let n = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(n);
            }
            Event::Text(e) => {
                let text = html_escape::decode_html_entities(&String::from_utf8_lossy(e.as_ref()))
                    .into_owned();
                stack.last_mut().unwrap().children.push(Node {
                    text: Some(text),
                    ..Node::default()
                });
            }
            Event::CData(e) => {
                stack.last_mut().unwrap().children.push(Node {
                    text: Some(String::from_utf8_lossy(e.as_ref()).into_owned()),
                    ..Node::default()
                });
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if stack.len() != 1 {
        return Err(error("invalid_archive"));
    }
    Ok(stack.pop().unwrap())
}
fn find<'a>(n: &'a Node, name: &str, out: &mut Vec<&'a Node>) {
    for c in &n.children {
        if local(&c.name) == name {
            out.push(c);
        }
        find(c, name, out);
    }
}
fn all<'a>(n: &'a Node, name: &str) -> Vec<&'a Node> {
    let mut out = Vec::new();
    find(n, name, &mut out);
    out
}
fn trim_js(s: &str) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let start = units
        .iter()
        .position(|x| !whitespace(*x))
        .unwrap_or(units.len());
    let end = units
        .iter()
        .rposition(|x| !whitespace(*x))
        .map_or(start, |i| i + 1);
    String::from_utf16_lossy(&units[start..end])
}
fn content(n: &Node) -> String {
    if let Some(t) = &n.text {
        return t.clone();
    }
    n.children.iter().map(content).collect()
}
fn safe(path: &str) -> Result<String> {
    if path.is_empty()
        || path.contains('\\')
        || path.contains('\0')
        || path.starts_with('/')
        || path.as_bytes().get(1) == Some(&b':')
    {
        return Err(error("invalid_archive_path"));
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        if part == ".." {
            return Err(error("invalid_archive_path"));
        }
        if !part.is_empty() && part != "." {
            parts.push(part);
        }
    }
    Ok(parts.join("/"))
}
fn joined(base: &str, path: &str) -> Result<String> {
    // Node path.posix.join normalizes navigation's relative segments before
    // safeArchivePath checks the result. ZIP entry names themselves stay strict.
    let combined = format!("{base}/{path}");
    let mut parts = Vec::new();
    for part in combined.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    safe(&parts.join("/"))
}
fn directory(path: &str) -> &str {
    path.rsplit_once('/').map(|x| x.0).unwrap_or(".")
}
fn decoded(path: &str) -> Result<String> {
    percent_encoding::percent_decode_str(path)
        .decode_utf8()
        .map(|x| x.into_owned())
        .map_err(|_| error("invalid_archive_path"))
}
#[derive(Clone)]
struct Run {
    start: usize,
    end: usize,
    cfi: String,
}
#[derive(Clone)]
struct Range {
    start: usize,
    end: usize,
    tag: String,
    id: Option<String>,
}
fn walk(
    nodes: &[Node],
    parent: &str,
    enabled: bool,
    capture_structure: bool,
    text: &mut Vec<u16>,
    runs: &mut Vec<Run>,
    ranges: &mut Vec<Range>,
) {
    let mut elements = 0;
    for n in nodes {
        if let Some(t) = &n.text {
            if enabled {
                let start = text.len();
                text.extend(t.encode_utf16());
                runs.push(Run {
                    start,
                    end: text.len(),
                    cfi: format!("{parent}/{}", elements * 2 + 1),
                });
            }
            continue;
        }
        elements += 1;
        let tag = local(&n.name);
        let child = format!("{parent}/{}", elements * 2);
        let visible = (enabled || tag == "body") && !matches!(tag, "head" | "script" | "style");
        let start = text.len();
        walk(
            &n.children,
            &child,
            visible,
            capture_structure,
            text,
            runs,
            ranges,
        );
        let id = n.attrs.get("id").cloned();
        if capture_structure
            && visible
            && ((matches!(
                tag,
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "li" | "pre" | "table"
            ) && text.len() > start)
                || id.is_some())
        {
            ranges.push(Range {
                start,
                end: text.len(),
                tag: tag.to_owned(),
                id,
            });
        }
        if visible
            && matches!(
                tag,
                "p" | "div" | "section" | "li" | "br" | "h1" | "h2" | "h3"
            )
        {
            text.push(10);
        }
    }
}
fn cfi(runs: &[Run], index: usize, offset: usize) -> Option<String> {
    runs.iter()
        .find(|r| r.end > offset && r.start <= offset)
        .map(|r| {
            format!(
                "epubcfi(/6/{}!{}:{})",
                (index + 1) * 2,
                r.cfi,
                offset - r.start
            )
        })
}
// UTF-16 arrays preserve strings containing a lone surrogate at a legacy slice boundary.
fn u16value(s: &[u16]) -> Value {
    match String::from_utf16(s) {
        Ok(text) => json!(text),
        Err(_) => json!({"utf16":s}),
    }
}
#[derive(Clone)]
struct Nav {
    parent: Option<String>,
    title: String,
}
fn navigation(tree: &Node, base: &str, ncx: bool) -> Result<HashMap<String, Nav>> {
    fn visit(
        nodes: &[Node],
        base: &str,
        ncx: bool,
        parent: Option<String>,
        out: &mut HashMap<String, Nav>,
    ) -> Result<()> {
        for n in nodes {
            let tag = local(&n.name);
            if tag == if ncx { "navPoint" } else { "li" } {
                let links = all(n, if ncx { "content" } else { "a" });
                let link = links.first().copied();
                let href = link.and_then(|l| l.attrs.get(if ncx { "src" } else { "href" }));
                let mut next = parent.clone();
                if let Some(href) = href {
                    if !href
                        .split(':')
                        .next()
                        .unwrap_or("")
                        .chars()
                        .all(|c| c.is_ascii_alphabetic())
                        || !href.contains(':')
                    {
                        let (file, anchor) = href
                            .split_once('#')
                            .map(|(a, b)| (a, Some(b)))
                            .unwrap_or((href, None));
                        let mut key = joined(base, &decoded(file)?)?;
                        if let Some(anchor) = anchor {
                            key.push('#');
                            key.push_str(&decoded(anchor)?);
                        }
                        let labels = all(n, "navLabel");
                        let label = if ncx { labels.first().copied() } else { link };
                        out.insert(
                            key.clone(),
                            Nav {
                                parent: parent.clone(),
                                title: trim_js(&label.map(content).unwrap_or_default()),
                            },
                        );
                        next = Some(key);
                    }
                }
                let children: Vec<Node> = n
                    .children
                    .iter()
                    .filter(|c| local(&c.name) == if ncx { "navPoint" } else { "ol" })
                    .cloned()
                    .collect();
                visit(&children, base, ncx, next, out)?;
            } else {
                visit(&n.children, base, ncx, parent.clone(), out)?;
            }
        }
        Ok(())
    }
    let mut out = HashMap::new();
    let choices = all(tree, if ncx { "navMap" } else { "nav" });
    let toc = if ncx {
        choices.first().copied()
    } else {
        choices
            .iter()
            .find(|n| n.attrs.get("epub:type").is_some_and(|x| x == "toc"))
            .copied()
            .or(choices.first().copied())
    };
    if let Some(toc) = toc {
        visit(&toc.children, base, ncx, None, &mut out)?;
    }
    Ok(out)
}
/// Decode only requested ZIP entries; no extraction to user-controlled paths.
pub fn parse(
    root: &Path,
    path: &Path,
    cancel: &AtomicBool,
    capture_structure: bool,
    mut emit: impl FnMut(Value) -> Result<()>,
) -> Result<usize> {
    let file =
        std::fs::File::open(input_path(root, path)?).map_err(|_| error("input_unavailable"))?;
    if file
        .metadata()
        .map_err(|_| error("input_unavailable"))?
        .len()
        > 256 * 1024 * 1024
    {
        return Err(error("input_limit"));
    }
    let mut metadata = file.try_clone().map_err(|_| error("input_unavailable"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| error("invalid_archive"))?;
    if archive.len() > 10_000 {
        return Err(error("archive_too_large"));
    }
    let mut map = HashMap::new();
    let mut total = 0u64;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|_| error("invalid_archive"))?;
        total = total
            .checked_add(entry.size())
            .ok_or_else(|| error("archive_too_large"))?;
        if total > 256 * 1024 * 1024 {
            return Err(error("archive_too_large"));
        }
        metadata
            .seek(SeekFrom::Start(entry.central_header_start() + 8))
            .map_err(|_| error("invalid_archive"))?;
        let mut flags = [0u8; 2];
        metadata
            .read_exact(&mut flags)
            .map_err(|_| error("invalid_archive"))?;
        let name = if u16::from_le_bytes(flags) & 0x800 != 0 {
            String::from_utf8_lossy(entry.name_raw()).into_owned()
        } else {
            entry.name_raw().iter().map(|b| char::from(*b)).collect()
        };
        let clean = safe(&name)?;
        if !name.ends_with('/') {
            map.insert(clean, i);
        }
    }
    let mut read = |path: &str| -> Result<Vec<u8>> {
        stopped(cancel)?;
        let i = map.get(path).ok_or_else(|| error("epub_chapter"))?;
        let file = archive.by_index(*i).map_err(|_| error("invalid_archive"))?;
        let size = file.size();
        let mut bytes = Vec::new();
        file.take(size + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| error("invalid_archive"))?;
        if bytes.len() as u64 != size {
            return Err(error("invalid_archive"));
        }
        Ok(bytes)
    };
    let container = xml(&read("META-INF/container.xml").map_err(|_| error("epub_container"))?)?;
    let roots = all(&container, "rootfile");
    let package = safe(
        roots
            .first()
            .and_then(|n| n.attrs.get("full-path"))
            .ok_or_else(|| error("epub_package"))?,
    )?;
    let tree = xml(&read(&package).map_err(|_| error("epub_package"))?)?;
    let mut manifest = HashMap::new();
    let mut nav_path = None;
    let mut ncx_path = None;
    for item in all(&tree, "item") {
        if let (Some(id), Some(href)) = (item.attrs.get("id"), item.attrs.get("href")) {
            manifest.insert(id.to_owned(), href.to_owned());
        }
        if let Some(href) = item.attrs.get("href") {
            if item
                .attrs
                .get("properties")
                .is_some_and(|s| s.split_whitespace().any(|x| x == "nav"))
            {
                nav_path = Some(href.to_owned());
            }
            if item
                .attrs
                .get("media-type")
                .is_some_and(|s| s == "application/x-dtbncx+xml")
            {
                ncx_path = Some(href.to_owned());
            }
        }
    }
    let mut nav = HashMap::new();
    if capture_structure {
        if let Some(href) = nav_path.as_ref().or(ncx_path.as_ref()) {
            let path = joined(directory(&package), href)?;
            if map.contains_key(&path) {
                nav = navigation(&xml(&read(&path)?)?, directory(&path), nav_path.is_none())?;
            }
        }
    }
    let spine = all(&tree, "itemref");
    if spine.is_empty() {
        return Err(error("epub_spine"));
    }
    let mut count = 0;
    for (index, item) in spine.iter().enumerate() {
        let href = item
            .attrs
            .get("idref")
            .and_then(|id| manifest.get(id))
            .ok_or_else(|| error("epub_spine"))?;
        let clean = joined(
            directory(&package),
            &decoded(href.split('#').next().unwrap_or(href))?,
        )?;
        let html = xml(&read(&clean)?)?;
        let titles = all(&html, "title");
        let heading = trim_js(
            &titles
                .first()
                .filter(|n| n.name == "title")
                .map(|n| content(n))
                .unwrap_or_default(),
        );
        let heading = if heading.is_empty() {
            href.clone()
        } else {
            heading
        };
        let roots = all(&html, "html");
        let root = roots.first().copied();
        let mut text = Vec::new();
        let mut runs = Vec::new();
        let mut ranges = Vec::new();
        walk(
            &root.unwrap_or(&html).children,
            "",
            root.is_none(),
            capture_structure,
            &mut text,
            &mut runs,
            &mut ranges,
        );
        ranges.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
        if capture_structure && text.iter().any(|c| !whitespace(*c)) {
            let chapter = nav.get(&clean);
            emit(
                json!({"type":"range","key":clean,"parent":chapter.and_then(|n|n.parent.clone()),"kind":"chapter","title":chapter.filter(|n|!n.title.is_empty()).map(|n|n.title.clone()).unwrap_or(heading.clone()),"depth":0,"locator":{"type":"epub","href":clean,"start":0,"end":text.len(),"quote":u16value(&text),"cfi":cfi(&runs,index,0)}}),
            )?;
            let mut headings: Vec<(usize, String)> = Vec::new();
            let mut ends = vec![text.len(); ranges.len()];
            let mut next = text.len();
            let mut content_ends = HashMap::<usize, usize>::new();
            for r in &ranges {
                if r.end > r.start {
                    content_ends
                        .entry(r.start)
                        .and_modify(|v| *v = (*v).min(r.end))
                        .or_insert(r.end);
                }
            }
            for (i, r) in ranges.iter().enumerate().rev() {
                if let Some(end) = content_ends.get(&r.start) {
                    next = *end;
                }
                ends[i] = if r.end > r.start { r.end } else { next };
            }
            for (i, r) in ranges.iter().enumerate() {
                let level = if r.tag.len() == 2 && r.tag.starts_with('h') {
                    r.tag[1..]
                        .parse::<usize>()
                        .ok()
                        .filter(|n| (1..=6).contains(n))
                } else {
                    None
                };
                if let Some(level) = level {
                    while headings.last().is_some_and(|h| h.0 >= level) {
                        headings.pop();
                    }
                }
                let key =
                    r.id.as_ref()
                        .map(|id| format!("{clean}#{id}"))
                        .unwrap_or_else(|| format!("{clean}:{}:{}", r.start, r.tag));
                let link = nav.get(&key);
                if link.is_none()
                    && level.is_none()
                    && !matches!(r.tag.as_str(), "p" | "li" | "pre" | "table")
                {
                    continue;
                }
                let end = ends[i];
                let title = link
                    .filter(|n| !n.title.is_empty())
                    .map(|n| json!(n.title))
                    .unwrap_or_else(|| u16value(&text[r.start..end.min(r.start + 250)]));
                emit(
                    json!({"type":"range","key":key,"parent":if let Some(link)=link{link.parent.clone().unwrap_or(clean.clone())}else{headings.last().map(|h|h.1.clone()).unwrap_or(clean.clone())},"kind":if level.is_some()||link.is_some(){"section"}else{&r.tag},"title":title,"depth":headings.len()+1,"locator":{"type":"epub","href":clean,"cfi":cfi(&runs,index,r.start),"start":r.start,"end":end,"quote":u16value(&text[r.start..end])}}),
                )?;
                if let Some(level) = level {
                    headings.push((level, key));
                }
            }
        }
        for part in split_text(&text, 1800)? {
            let quote = u16value(&text[part.start..part.end]);
            emit(
                json!({"type":"block","text":quote,"heading":heading,"locator":{"type":"epub","href":clean,"cfi":cfi(&runs,index,part.start),"start":part.start,"end":part.end,"quote":quote}}),
            )?;
            count += 1;
            if count > 100_000 {
                return Err(error("document_too_large"));
            }
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wire_strings_preserve_lone_surrogates() {
        let normal: Vec<_> = "中文😀".encode_utf16().collect();
        assert_eq!(u16value(&normal), json!("中文😀"));
        assert_eq!(
            u16value(&[0xd800, 65, 0xdfff]),
            json!({"utf16":[0xd800,65,0xdfff]})
        );
    }
}
