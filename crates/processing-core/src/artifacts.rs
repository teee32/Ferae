//! Attempt-owned bounded transport artifacts. Source limits do not apply to
//! expanded wire encodings; strings retain their exact UTF-16 code units.
use crate::{error, files, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

const CHUNK: usize = 64 * 1024;
pub const MAX_UNITS: u64 = 256 * 1024 * 1024;
const MAX_POOL_BYTES: u64 = MAX_UNITS * 2 * 200_000;
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StringRef {
    pub offset: u64,
    pub length: u64,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Artifact {
    pub path: PathBuf,
    pub sha256: String,
    pub bytes: u64,
}
enum PoolStorage {
    File(File),
    Inline(Vec<u8>),
}
pub struct Utf16Pool {
    storage: PoolStorage,
    bytes: u64,
}
impl Utf16Pool {
    pub fn open(root: &Path, artifact: &Artifact, cancel: &AtomicBool) -> Result<Self> {
        let mut file = File::open(files::input_path(root, &artifact.path)?)
            .map_err(|_| error("input_unavailable"))?;
        if artifact.bytes > MAX_POOL_BYTES
            || !artifact.bytes.is_multiple_of(2)
            || file
                .metadata()
                .map_err(|_| error("input_unavailable"))?
                .len()
                != artifact.bytes
        {
            return Err(error("input_limit"));
        }
        let mut hash = Sha256::new();
        let mut buffer = [0u8; CHUNK];
        let mut count = 0u64;
        loop {
            files::stopped(cancel)?;
            let remaining = (artifact.bytes + 1 - count).min(CHUNK as u64) as usize;
            let n = file
                .read(&mut buffer[..remaining])
                .map_err(|_| error("input_read"))?;
            if n == 0 {
                break;
            }
            count += n as u64;
            if count > artifact.bytes {
                return Err(error("input_limit"));
            }
            hash.update(&buffer[..n]);
        }
        if count != artifact.bytes
            || file.metadata().map_err(|_| error("input_read"))?.len() != artifact.bytes
            || format!("{:x}", hash.finalize()) != artifact.sha256
        {
            return Err(error("source_changed"));
        }
        Ok(Self {
            storage: PoolStorage::File(file),
            bytes: artifact.bytes,
        })
    }
    pub fn from_bytes(artifact: &Artifact, bytes: Vec<u8>, cancel: &AtomicBool) -> Result<Self> {
        files::stopped(cancel)?;
        if !artifact.path.as_os_str().is_empty()
            || bytes.len() > crate::MAX_FRAME_BYTES
            || bytes.len() as u64 != artifact.bytes
            || !bytes.len().is_multiple_of(2)
        {
            return Err(error("input_limit"));
        }
        if files::hex_hash(&bytes) != artifact.sha256 {
            return Err(error("source_changed"));
        }
        Ok(Self {
            storage: PoolStorage::Inline(bytes),
            bytes: artifact.bytes,
        })
    }
    pub fn validate(&self, reference: &StringRef) -> Result<()> {
        let end = reference
            .length
            .checked_mul(2)
            .and_then(|n| n.checked_add(reference.offset))
            .ok_or_else(|| error("input_limit"))?;
        if !reference.offset.is_multiple_of(2) || reference.length > MAX_UNITS || end > self.bytes {
            return Err(error("input_limit"));
        }
        Ok(())
    }
    pub fn read(&mut self, reference: &StringRef, cancel: &AtomicBool) -> Result<Vec<u16>> {
        self.validate(reference)?;
        files::stopped(cancel)?;
        let file = match &mut self.storage {
            PoolStorage::Inline(bytes) => {
                let start = reference.offset as usize;
                let end = start + reference.length as usize * 2;
                return Ok(bytes[start..end]
                    .chunks_exact(2)
                    .map(|b| u16::from_le_bytes([b[0], b[1]]))
                    .collect());
            }
            PoolStorage::File(file) => file,
        };
        file.seek(SeekFrom::Start(reference.offset))
            .map_err(|_| error("input_read"))?;
        let mut result = Vec::with_capacity(reference.length as usize);
        let mut buffer = [0u8; CHUNK];
        let mut remaining = reference.length * 2;
        while remaining > 0 {
            files::stopped(cancel)?;
            let n = remaining.min(CHUNK as u64) as usize;
            file.read_exact(&mut buffer[..n])
                .map_err(|_| error("input_read"))?;
            result.extend(
                buffer[..n]
                    .chunks_exact(2)
                    .map(|b| u16::from_le_bytes([b[0], b[1]])),
            );
            remaining -= n as u64;
        }
        Ok(result)
    }
}
pub struct Utf16Writer {
    file: BufWriter<File>,
    path: PathBuf,
    hash: Sha256,
    bytes: u64,
    entries: HashMap<[u8; 32], StringRef>,
}
impl Utf16Writer {
    pub fn create(root: &Path, path: &Path) -> Result<Self> {
        let path = files::output_path(root, path)?;
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| error("output_unavailable"))?;
        Ok(Self {
            file: BufWriter::new(file),
            path,
            hash: Sha256::new(),
            bytes: 0,
            entries: HashMap::new(),
        })
    }
    pub fn append(&mut self, units: &[u16], cancel: &AtomicBool) -> Result<StringRef> {
        if units.len() as u64 > MAX_UNITS {
            return Err(error("input_limit"));
        }
        let mut hash = Sha256::new();
        let mut buffer = Vec::with_capacity(CHUNK);
        for chunk in units.chunks(CHUNK / 2) {
            files::stopped(cancel)?;
            buffer.clear();
            for unit in chunk {
                buffer.extend(unit.to_le_bytes());
            }
            hash.update(&buffer);
        }
        let key: [u8; 32] = hash.finalize().into();
        if let Some(old) = self.entries.get(&key) {
            return Ok(old.clone());
        }
        let reference = StringRef {
            offset: self.bytes,
            length: units.len() as u64,
        };
        if self.bytes + units.len() as u64 * 2 > MAX_POOL_BYTES {
            return Err(error("input_limit"));
        }
        for chunk in units.chunks(CHUNK / 2) {
            files::stopped(cancel)?;
            buffer.clear();
            for unit in chunk {
                buffer.extend(unit.to_le_bytes());
            }
            self.file
                .write_all(&buffer)
                .map_err(|_| error("output_write"))?;
            self.hash.update(&buffer);
            self.bytes += buffer.len() as u64;
        }
        self.entries.insert(key, reference.clone());
        Ok(reference)
    }
    pub fn matches(
        &mut self,
        reference: &StringRef,
        units: &[u16],
        cancel: &AtomicBool,
    ) -> Result<bool> {
        if reference.length != units.len() as u64
            || reference
                .offset
                .checked_add(reference.length.saturating_mul(2))
                .is_none_or(|end| end > self.bytes)
        {
            return Ok(false);
        }
        self.file.flush().map_err(|_| error("output_write"))?;
        let mut file = File::open(&self.path).map_err(|_| error("output_read"))?;
        file.seek(SeekFrom::Start(reference.offset))
            .map_err(|_| error("output_read"))?;
        let mut buffer = [0u8; CHUNK];
        for chunk in units.chunks(CHUNK / 2) {
            files::stopped(cancel)?;
            let n = chunk.len() * 2;
            file.read_exact(&mut buffer[..n])
                .map_err(|_| error("output_read"))?;
            if !buffer[..n]
                .chunks_exact(2)
                .zip(chunk)
                .all(|(bytes, unit)| u16::from_le_bytes([bytes[0], bytes[1]]) == *unit)
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
    pub fn finish(mut self) -> Result<Artifact> {
        self.file.flush().map_err(|_| error("output_write"))?;
        self.file
            .get_ref()
            .sync_all()
            .map_err(|_| error("output_write"))?;
        Ok(Artifact {
            path: self.path,
            sha256: format!("{:x}", self.hash.finalize()),
            bytes: self.bytes,
        })
    }
}
pub struct RowWriter {
    file: Option<BufWriter<File>>,
    prefix: Vec<u8>,
    path: PathBuf,
    hash: Sha256,
    bytes: u64,
    count: usize,
    strings: Option<Utf16Writer>,
    maximum: usize,
    row_limit: usize,
    chapter: Option<(String, StringRef)>,
}
impl RowWriter {
    pub fn create(
        root: &Path,
        directory: &Path,
        strings: bool,
        maximum: usize,
        row_limit: usize,
    ) -> Result<Self> {
        Self::create_with_inline(root, directory, strings, maximum, row_limit, false)
    }
    fn open_file(path: &Path) -> Result<BufWriter<File>> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map(BufWriter::new)
            .map_err(|_| error("output_unavailable"))
    }
    pub fn create_with_inline(
        root: &Path,
        directory: &Path,
        strings: bool,
        maximum: usize,
        row_limit: usize,
        inline: bool,
    ) -> Result<Self> {
        let path = files::output_path(root, &directory.join("result-rows.jsonl"))?;
        let file = if inline && !strings {
            None
        } else {
            Some(Self::open_file(&path)?)
        };
        Ok(Self {
            file,
            prefix: if inline && !strings {
                Vec::with_capacity(CHUNK)
            } else {
                Vec::new()
            },
            path,
            hash: Sha256::new(),
            bytes: 0,
            count: 0,
            strings: if strings {
                Some(Utf16Writer::create(
                    root,
                    &directory.join("result-strings.utf16"),
                )?)
            } else {
                None
            },
            maximum,
            row_limit,
            chapter: None,
        })
    }
    fn externalize(pool: &mut Utf16Writer, value: Value, cancel: &AtomicBool) -> Result<Value> {
        match value {
            Value::String(text) => {
                Ok(json!({"$utf16":pool.append(&text.encode_utf16().collect::<Vec<_>>(),cancel)?}))
            }
            Value::Array(values) => Ok(Value::Array(
                values
                    .into_iter()
                    .map(|v| Self::externalize(pool, v, cancel))
                    .collect::<Result<_>>()?,
            )),
            Value::Object(mut values) => {
                if values.len() == 1 && values.contains_key("utf16") {
                    let units = values
                        .remove("utf16")
                        .and_then(|v| v.as_array().cloned())
                        .ok_or_else(|| error("output_invalid"))?
                        .into_iter()
                        .map(|v| {
                            v.as_u64()
                                .and_then(|n| u16::try_from(n).ok())
                                .ok_or_else(|| error("output_invalid"))
                        })
                        .collect::<Result<Vec<_>>>()?;
                    return Ok(json!({"$utf16":pool.append(&units,cancel)?}));
                }
                Ok(Value::Object(
                    values
                        .into_iter()
                        .map(|(k, v)| Ok((k, Self::externalize(pool, v, cancel)?)))
                        .collect::<Result<_>>()?,
                ))
            }
            other => Ok(other),
        }
    }
    fn units(value: &Value) -> Result<Vec<u16>> {
        if let Some(text) = value.as_str() {
            return Ok(text.encode_utf16().collect());
        }
        value
            .get("utf16")
            .and_then(Value::as_array)
            .ok_or_else(|| error("output_invalid"))?
            .iter()
            .map(|v| {
                v.as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .ok_or_else(|| error("output_invalid"))
            })
            .collect()
    }
    fn chapter_slices(&mut self, value: &mut Value, cancel: &AtomicBool) -> Result<()> {
        let Some(pool) = self.strings.as_mut() else {
            return Ok(());
        };
        let Some(locator) = value.get("locator") else {
            return Ok(());
        };
        let href = locator
            .get("href")
            .and_then(Value::as_str)
            .ok_or_else(|| error("output_invalid"))?
            .to_owned();
        let quote = locator
            .get("quote")
            .ok_or_else(|| error("output_invalid"))?;
        let units = Self::units(quote)?;
        let start = locator
            .get("start")
            .and_then(Value::as_u64)
            .ok_or_else(|| error("output_invalid"))?;
        let end = locator
            .get("end")
            .and_then(Value::as_u64)
            .ok_or_else(|| error("output_invalid"))?;
        let is_chapter = value.get("kind").and_then(Value::as_str) == Some("chapter")
            && value.get("type").and_then(Value::as_str) == Some("range");
        let reference = if is_chapter {
            let reference = pool.append(&units, cancel)?;
            self.chapter = Some((href, reference.clone()));
            Some(reference)
        } else if let Some((chapter_href, chapter_ref)) = &self.chapter {
            if *chapter_href == href && start <= end && end <= chapter_ref.length {
                let reference = StringRef {
                    offset: chapter_ref.offset + start * 2,
                    length: end - start,
                };
                if pool.matches(&reference, &units, cancel)? {
                    Some(reference)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };
        if let Some(reference) = reference {
            let same_text = value.get("text").is_some_and(|text| text == quote);
            value["locator"]["quote"] = json!({"$utf16":reference});
            if same_text {
                value["text"] = json!({"$utf16":reference});
            }
            // Generated range titles are prefixes of this exact source slice.
            if let Some(title) = value.get("title") {
                let title_units = Self::units(title)?;
                if units.starts_with(&title_units) {
                    value["title"] = json!({"$utf16":StringRef{offset:reference.offset,length:title_units.len() as u64}});
                }
            }
        }
        Ok(())
    }
    pub fn push(&mut self, mut value: Value, cancel: &AtomicBool) -> Result<()> {
        files::stopped(cancel)?;
        if self.count >= self.maximum {
            return Err(error("document_too_large"));
        }
        self.chapter_slices(&mut value, cancel)?;
        let value = if let Some(pool) = self.strings.as_mut() {
            Self::externalize(pool, value, cancel)?
        } else {
            value
        };
        let mut row = serde_json::to_vec(&value).map_err(|_| error("output_invalid"))?;
        if row.len() > self.row_limit {
            return Err(error("output_limit"));
        }
        row.push(b'\n');
        // Hold at most one 64 KiB prefix. On overflow spill it exactly once
        // and stream subsequent rows under the original per-row budget.
        if self.file.is_none() && self.prefix.len() + row.len() > CHUNK {
            let mut file = Self::open_file(&self.path)?;
            file.write_all(&self.prefix)
                .map_err(|_| error("output_write"))?;
            self.prefix = Vec::new();
            self.file = Some(file);
        }
        if let Some(file) = &mut self.file {
            file.write_all(&row).map_err(|_| error("output_write"))?;
        } else {
            self.prefix.extend_from_slice(&row);
        }
        self.hash.update(&row);
        self.bytes += row.len() as u64;
        self.count += 1;
        Ok(())
    }
    pub fn finish(self) -> Result<Value> {
        let sha256 = format!("{:x}", self.hash.finalize());
        let rows = if let Some(mut file) = self.file {
            file.flush().map_err(|_| error("output_write"))?;
            file.get_ref()
                .sync_all()
                .map_err(|_| error("output_write"))?;
            json!(Artifact {
                path: self.path,
                sha256,
                bytes: self.bytes
            })
        } else {
            let text = String::from_utf8(self.prefix).map_err(|_| error("output_invalid"))?;
            json!({"inline_utf8":text,"sha256":sha256,"bytes":self.bytes})
        };
        Ok(
            json!({"format":"artifact-rows-v1","count":self.count,"rows":rows,"strings":self.strings.map(Utf16Writer::finish).transpose()?}),
        )
    }
}
