use crate::{error, text::whitespace, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
#[derive(Deserialize)]
pub struct Range {
    pub key: String,
    pub parent: Option<String>,
    pub group: String,
    pub start: usize,
    pub end: usize,
    pub quote: Vec<u16>,
}
#[derive(Deserialize)]
pub struct Block {
    pub id: String,
    pub group: String,
    pub start: usize,
    pub end: usize,
    pub text: Vec<u16>,
}
#[derive(Serialize)]
pub struct Span {
    pub source_block_id: String,
    pub start: usize,
    pub end: usize,
}
#[derive(Serialize)]
pub struct Bound {
    pub key: String,
    pub depth: usize,
    pub block_spans: Vec<Span>,
}
pub fn bind(ranges: Vec<Range>, blocks: Vec<Block>) -> Result<Vec<Bound>> {
    if ranges.len() > 100_000 || blocks.len() > 100_000 {
        return Err(error("structure_limit"));
    }
    let mut by_key = HashMap::new();
    for (i, r) in ranges.iter().enumerate() {
        if r.end < r.start || r.end - r.start != r.quote.len() {
            return Err(error("structure_source_mismatch"));
        }
        if by_key.insert(r.key.clone(), i).is_some() {
            return Err(error("structure_duplicate_anchor"));
        }
    }
    let mut groups: HashMap<&str, Vec<&Block>> = HashMap::new();
    for b in &blocks {
        if b.end < b.start || b.end - b.start != b.text.len() {
            return Err(error("structure_source_mismatch"));
        }
        groups.entry(&b.group).or_default().push(b);
    }
    for list in groups.values_mut() {
        list.sort_by_key(|b| b.start);
    }
    let mut out = Vec::with_capacity(ranges.len());
    for r in &ranges {
        let mut depth = 0;
        let mut seen = HashSet::new();
        seen.insert(&r.key);
        let mut parent = r.parent.as_ref();
        while let Some(p) = parent.and_then(|key| by_key.get(key).map(|i| &ranges[*i])) {
            if !seen.insert(&p.key) || seen.len() > 100 {
                return Err(error("structure_hierarchy"));
            }
            depth += 1;
            parent = p.parent.as_ref();
        }
        let mut covered = r.start;
        let mut spans = Vec::new();
        if let Some(list) = groups.get(r.group.as_str()) {
            let first = list.partition_point(|b| b.end <= r.start);
            for b in &list[first..] {
                if b.start >= r.end {
                    break;
                }
                let left = b.start.max(r.start);
                let right = b.end.min(r.end);
                if right <= left {
                    continue;
                }
                if covered < left
                    && r.quote[covered - r.start..left - r.start]
                        .iter()
                        .any(|c| !whitespace(*c))
                {
                    return Err(error("structure_source_mismatch"));
                }
                if b.text[left - b.start..right - b.start]
                    != r.quote[left - r.start..right - r.start]
                {
                    return Err(error("structure_source_mismatch"));
                }
                spans.push(Span {
                    source_block_id: b.id.clone(),
                    start: left - b.start,
                    end: right - b.start,
                });
                covered = right;
            }
        }
        if covered < r.end && r.quote[covered - r.start..].iter().any(|c| !whitespace(*c)) {
            return Err(error("structure_source_mismatch"));
        }
        out.push(Bound {
            key: r.key.clone(),
            depth,
            block_spans: spans,
        });
    }
    Ok(out)
}

#[derive(Deserialize)]
struct ArtifactRange {
    key: crate::artifacts::StringRef,
    parent: Option<crate::artifacts::StringRef>,
    group: crate::artifacts::StringRef,
    start: usize,
    end: usize,
    quote: crate::artifacts::StringRef,
}
#[derive(Deserialize)]
struct ArtifactBlock {
    id: crate::artifacts::StringRef,
    group: crate::artifacts::StringRef,
    start: usize,
    end: usize,
    text: crate::artifacts::StringRef,
}
#[derive(Deserialize)]
struct ArtifactInput {
    strings: crate::artifacts::Artifact,
    ranges: Vec<ArtifactRange>,
    blocks: Vec<ArtifactBlock>,
}
#[derive(Serialize)]
pub struct ArtifactSpan {
    block_index: usize,
    start: usize,
    end: usize,
}
#[derive(Serialize)]
pub struct BoundArtifact {
    range_index: usize,
    depth: usize,
    block_spans: Vec<ArtifactSpan>,
}

// Only metadata is materialized. Quotes and source text remain in the verified
// pool, even when thousands of structural ranges cover the same chapter.
struct PooledRange {
    parent: Option<std::rc::Rc<[u16]>>,
    group: usize,
    start: usize,
    end: usize,
    quote: crate::artifacts::StringRef,
}
struct PooledBlock {
    start: usize,
    end: usize,
    text: crate::artifacts::StringRef,
}
type MetadataCache = HashMap<(u64, u64), std::rc::Rc<[u16]>>;
fn metadata(
    pool: &mut crate::artifacts::Utf16Pool,
    reference: &crate::artifacts::StringRef,
    cache: &mut MetadataCache,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<std::rc::Rc<[u16]>> {
    let key = (reference.offset, reference.length);
    if let Some(value) = cache.get(&key) {
        return Ok(value.clone());
    }
    let value: std::rc::Rc<[u16]> = pool.read(reference, cancel)?.into();
    cache.insert(key, value.clone());
    Ok(value)
}
fn slice_reference(
    reference: &crate::artifacts::StringRef,
    start: usize,
    length: usize,
) -> Result<crate::artifacts::StringRef> {
    let end = start
        .checked_add(length)
        .ok_or_else(|| error("input_limit"))?;
    if end as u64 > reference.length {
        return Err(error("input_limit"));
    }
    let offset = (start as u64)
        .checked_mul(2)
        .and_then(|n| reference.offset.checked_add(n))
        .ok_or_else(|| error("input_limit"))?;
    Ok(crate::artifacts::StringRef {
        offset,
        length: length as u64,
    })
}
fn whitespace_span(
    pool: &mut crate::artifacts::Utf16Pool,
    reference: &crate::artifacts::StringRef,
    start: usize,
    end: usize,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<bool> {
    for at in (start..end).step_by(32 * 1024) {
        let units = pool.read(
            &slice_reference(reference, at, (end - at).min(32 * 1024))?,
            cancel,
        )?;
        if units.iter().any(|unit| !whitespace(*unit)) {
            return Ok(false);
        }
    }
    Ok(true)
}
fn equal_span(
    pool: &mut crate::artifacts::Utf16Pool,
    left: &crate::artifacts::StringRef,
    left_start: usize,
    right: &crate::artifacts::StringRef,
    right_start: usize,
    length: usize,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<bool> {
    let left = slice_reference(left, left_start, length)?;
    let right = slice_reference(right, right_start, length)?;
    // References sharing the same verified bytes need no duplicate reads.
    if left.offset == right.offset {
        return Ok(true);
    }
    for at in (0..length).step_by(32 * 1024) {
        let size = (length - at).min(32 * 1024);
        if pool.read(&slice_reference(&left, at, size)?, cancel)?
            != pool.read(&slice_reference(&right, at, size)?, cancel)?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Bounded artifact transport for the same binder. Result indexes refer to the
/// original input order; the host supplies existing IDs and validates all spans.
pub fn bind_artifacts(
    root: &std::path::Path,
    input: &[u8],
    cancel: &std::sync::atomic::AtomicBool,
    emit: impl FnMut(BoundArtifact) -> Result<()>,
) -> Result<usize> {
    bind_artifacts_with_pool(root, input, None, cancel, emit)
}

pub fn bind_artifacts_with_pool(
    root: &std::path::Path,
    input: &[u8],
    strings: Option<Vec<u8>>,
    cancel: &std::sync::atomic::AtomicBool,
    mut emit: impl FnMut(BoundArtifact) -> Result<()>,
) -> Result<usize> {
    use crate::{artifacts::Utf16Pool, files};
    let body: ArtifactInput = serde_json::from_slice(input).map_err(|_| error("input_invalid"))?;
    if body.ranges.len() > 100_000 || body.blocks.len() > 100_000 {
        return Err(error("structure_limit"));
    }
    let mut pool = match strings {
        Some(bytes) => Utf16Pool::from_bytes(&body.strings, bytes, cancel)?,
        None => Utf16Pool::open(root, &body.strings, cancel)?,
    };
    let mut cache = MetadataCache::new();
    let mut by_key = HashMap::new();
    let mut group_ids = HashMap::new();
    let mut ranges = Vec::with_capacity(body.ranges.len());
    for (index, row) in body.ranges.into_iter().enumerate() {
        files::stopped(cancel)?;
        pool.validate(&row.quote)?;
        if row.end < row.start || (row.end - row.start) as u64 != row.quote.length {
            return Err(error("structure_source_mismatch"));
        }
        let key = metadata(&mut pool, &row.key, &mut cache, cancel)?;
        if by_key.insert(key, index).is_some() {
            return Err(error("structure_duplicate_anchor"));
        }
        let parent = row
            .parent
            .as_ref()
            .map(|value| metadata(&mut pool, value, &mut cache, cancel))
            .transpose()?;
        let group = metadata(&mut pool, &row.group, &mut cache, cancel)?;
        let next_group = group_ids.len();
        let group = *group_ids.entry(group).or_insert(next_group);
        ranges.push(PooledRange {
            parent,
            group,
            start: row.start,
            end: row.end,
            quote: row.quote,
        });
    }
    let mut blocks = Vec::with_capacity(body.blocks.len());
    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    for (index, row) in body.blocks.into_iter().enumerate() {
        files::stopped(cancel)?;
        pool.validate(&row.id)?;
        pool.validate(&row.text)?;
        if row.end < row.start || (row.end - row.start) as u64 != row.text.length {
            return Err(error("structure_source_mismatch"));
        }
        let group = metadata(&mut pool, &row.group, &mut cache, cancel)?;
        let next_group = group_ids.len();
        let group = *group_ids.entry(group).or_insert(next_group);
        groups.entry(group).or_default().push(index);
        blocks.push(PooledBlock {
            start: row.start,
            end: row.end,
            text: row.text,
        });
    }
    for list in groups.values_mut() {
        list.sort_by_key(|index| blocks[*index].start);
    }
    let mut depths: Vec<Option<usize>> = vec![None; ranges.len()];
    for (index, range) in ranges.iter().enumerate() {
        files::stopped(cancel)?;
        let mut covered = range.start;
        let mut spans = Vec::new();
        if let Some(list) = groups.get(&range.group) {
            let first = list.partition_point(|index| blocks[*index].end <= range.start);
            for block_index in &list[first..] {
                files::stopped(cancel)?;
                let block = &blocks[*block_index];
                if block.start >= range.end {
                    break;
                }
                let left = block.start.max(range.start);
                let right = block.end.min(range.end);
                if right <= left {
                    continue;
                }
                if covered < left
                    && !whitespace_span(
                        &mut pool,
                        &range.quote,
                        covered - range.start,
                        left - range.start,
                        cancel,
                    )?
                {
                    return Err(error("structure_source_mismatch"));
                }
                if !equal_span(
                    &mut pool,
                    &block.text,
                    left - block.start,
                    &range.quote,
                    left - range.start,
                    right - left,
                    cancel,
                )? {
                    return Err(error("structure_source_mismatch"));
                }
                spans.push(ArtifactSpan {
                    block_index: *block_index,
                    start: left - block.start,
                    end: right - block.start,
                });
                covered = right;
            }
        }
        if covered < range.end
            && !whitespace_span(
                &mut pool,
                &range.quote,
                covered - range.start,
                range.end - range.start,
                cancel,
            )?
        {
            return Err(error("structure_source_mismatch"));
        }
        // Match the legacy recursive memoization in input order. Its guard is
        // 100 *uncached* ancestors, not a maximum final hierarchy depth. A
        // previously cached parent is returned before the recursion guard.
        let mut path = Vec::new();
        let mut seen = HashSet::new();
        let mut current = index;
        let mut depth;
        loop {
            if let Some(cached) = depths[current] {
                depth = cached;
                break;
            }
            if seen.len() >= 100 || !seen.insert(current) {
                return Err(error("structure_hierarchy"));
            }
            let parent = ranges[current]
                .parent
                .as_ref()
                .filter(|key| !key.is_empty())
                .and_then(|key| by_key.get(key));
            if let Some(parent) = parent {
                path.push(current);
                current = *parent;
            } else {
                depth = 0;
                depths[current] = Some(0);
                break;
            }
        }
        for ancestor in path.into_iter().rev() {
            depth += 1;
            depths[ancestor] = Some(depth);
        }
        emit(BoundArtifact {
            range_index: index,
            depth,
            block_spans: spans,
        })?;
    }
    Ok(ranges.len())
}
