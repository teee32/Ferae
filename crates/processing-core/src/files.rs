use crate::{error, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

pub const MAX_INPUT: u64 = 256 * 1024 * 1024;
pub fn stopped(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        Err(error("request_cancelled"))
    } else {
        Ok(())
    }
}
pub fn input_path(root: &Path, path: &Path) -> Result<PathBuf> {
    let canonical = path
        .canonicalize()
        .map_err(|_| error("input_unavailable"))?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return Err(error("input_scope"));
    }
    Ok(canonical)
}
pub fn output_path(root: &Path, path: &Path) -> Result<PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| error("output_scope"))?
        .canonicalize()
        .map_err(|_| error("output_scope"))?;
    if !parent.starts_with(root) {
        return Err(error("output_scope"));
    }
    let name = path.file_name().ok_or_else(|| error("output_scope"))?;
    Ok(parent.join(name))
}
pub fn hex_hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn read_verified(
    root: &Path,
    path: &Path,
    expected: &str,
    cancel: &AtomicBool,
) -> Result<Vec<u8>> {
    read_verified_limit(root, path, expected, cancel, MAX_INPUT)
}
pub fn read_verified_limit(
    root: &Path,
    path: &Path,
    expected: &str,
    cancel: &AtomicBool,
    maximum: u64,
) -> Result<Vec<u8>> {
    read_verified_chunks(root, path, expected, cancel, maximum, |bytes, result| {
        result.extend_from_slice(bytes);
    })
}

/// Decode each full, aligned read directly into the kernel's single source
/// allocation. The original little-endian bytes are hashed before use.
pub fn read_verified_utf16(
    root: &Path,
    path: &Path,
    expected: &str,
    cancel: &AtomicBool,
    maximum: u64,
) -> Result<Vec<u16>> {
    read_verified_chunks(root, path, expected, cancel, maximum, |bytes, result| {
        result.extend(
            bytes
                .chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]])),
        );
    })
}

fn read_verified_chunks<T>(
    root: &Path,
    path: &Path,
    expected: &str,
    cancel: &AtomicBool,
    maximum: u64,
    mut receive: impl FnMut(&[u8], &mut Vec<T>),
) -> Result<Vec<T>> {
    let mut file = File::open(input_path(root, path)?).map_err(|_| error("input_unavailable"))?;
    let size = file
        .metadata()
        .map_err(|_| error("input_unavailable"))?
        .len();
    if size > maximum {
        return Err(error("input_limit"));
    }
    let unit = std::mem::size_of::<T>();
    if !(size as usize).is_multiple_of(unit) {
        return Err(error("input_encoding"));
    }
    stopped(cancel)?;
    let mut result = Vec::with_capacity(size as usize / unit);
    let mut remaining = size as usize;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    while remaining > 0 {
        stopped(cancel)?;
        let n = remaining.min(buffer.len());
        file.read_exact(&mut buffer[..n])
            .map_err(|_| error("input_read"))?;
        hash.update(&buffer[..n]);
        receive(&buffer[..n], &mut result);
        remaining -= n;
    }
    if file
        .read(&mut buffer[..1])
        .map_err(|_| error("input_read"))?
        != 0
        || format!("{:x}", hash.finalize()) != expected
    {
        return Err(error("source_changed"));
    }
    Ok(result)
}
#[derive(Deserialize)]
pub struct Chunk {
    pub path: PathBuf,
    pub bytes: u64,
    pub sha256: String,
}
#[derive(Deserialize)]
pub struct Assembly {
    pub chunks: Vec<Chunk>,
    pub output: PathBuf,
    pub bytes: u64,
    pub sha256: String,
}
#[derive(Serialize)]
pub struct Assembled {
    pub bytes: u64,
    pub sha256: String,
    pub leading: Vec<u8>,
}
pub fn assemble(root: &Path, args: Assembly, cancel: &AtomicBool) -> Result<Assembled> {
    assemble_with_sync_time(root, args, cancel, None)
}
pub fn assemble_with_sync_time(
    root: &Path,
    args: Assembly,
    cancel: &AtomicBool,
    sync_time: Option<&mut Duration>,
) -> Result<Assembled> {
    check_assembly(&args)?;
    let output = output_path(root, &args.output)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut dest = options
        .open(&output)
        .map_err(|_| error("output_unavailable"))?;
    let result = (|| {
        let assembled = read_assembly(
            &args,
            cancel,
            |chunk| {
                File::open(input_path(root, &chunk.path)?).map_err(|_| error("input_unavailable"))
            },
            &mut dest,
        )?;
        let started = sync_time.as_ref().map(|_| Instant::now());
        dest.sync_all().map_err(|_| error("output_write"))?;
        if let (Some(time), Some(started)) = (sync_time, started) {
            *time = started.elapsed();
        }
        Ok(assembled)
    })();
    drop(dest);
    if result.is_err() {
        let _ = fs::remove_file(output);
    }
    result
}

fn check_assembly(args: &Assembly) -> Result<()> {
    if args.chunks.is_empty() || args.chunks.len() > 1024 || args.bytes > 2 * 1024 * 1024 * 1024 {
        return Err(error("assembly_limit"));
    }
    Ok(())
}

fn read_assembly<R: Read>(
    args: &Assembly,
    cancel: &AtomicBool,
    mut open: impl FnMut(&Chunk) -> Result<R>,
    mut dest: impl Write,
) -> Result<Assembled> {
    // For a single chunk both authorities cover the same bytes. Compare
    // against both declared digests while hashing the stream only once.
    let mut whole = (args.chunks.len() > 1).then(Sha256::new);
    let mut digest = String::new();
    let mut size = 0u64;
    let mut leading = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    for chunk in &args.chunks {
        stopped(cancel)?;
        let mut file = open(chunk)?;
        let mut hash = Sha256::new();
        let mut count = 0u64;
        loop {
            stopped(cancel)?;
            let n = file.read(&mut buf).map_err(|_| error("input_read"))?;
            if n == 0 {
                break;
            }
            count += n as u64;
            size += n as u64;
            if count > chunk.bytes || size > args.bytes {
                return Err(error("size_mismatch"));
            }
            if leading.len() < 512 {
                leading.extend_from_slice(&buf[..n.min(512 - leading.len())]);
            }
            hash.update(&buf[..n]);
            if let Some(whole) = &mut whole {
                whole.update(&buf[..n]);
            }
            dest.write_all(&buf[..n])
                .map_err(|_| error("output_write"))?;
        }
        digest = format!("{:x}", hash.finalize());
        if count != chunk.bytes || digest != chunk.sha256 {
            return Err(error("chunk_integrity"));
        }
    }
    if let Some(whole) = whole {
        digest = format!("{:x}", whole.finalize());
    }
    if size != args.bytes || digest != args.sha256 {
        return Err(error("source_integrity"));
    }
    stopped(cancel)?;
    Ok(Assembled {
        bytes: size,
        sha256: digest,
        leading,
    })
}

/// The host holds the upload lock and a descriptor for the flushed ready chunk.
/// It alone can promote that inode after rechecking the response and its lease.
#[cfg(target_os = "linux")]
pub fn verify_chunk(
    root: &Path,
    args: &Assembly,
    expected: &serde_json::Value,
    cancel: &AtomicBool,
) -> Result<(Assembled, serde_json::Value)> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    check_assembly(args)?;
    let [chunk] = args.chunks.as_slice() else {
        return Err(error("assembly_limit"));
    };
    stopped(cancel)?;
    let output = output_path(root, &args.output)?;
    if !matches!(fs::symlink_metadata(output), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
        return Err(error("output_unavailable"));
    }
    let check = |metadata: fs::Metadata| {
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err(error("chunk_integrity"));
        }
        if metadata.len() != chunk.bytes || chunk.bytes != args.bytes {
            return Err(error("size_mismatch"));
        }
        let ns = |s: i64, n: i64| i128::from(s) * 1_000_000_000 + i128::from(n);
        Ok((
            metadata.dev(),
            metadata.ino(),
            ns(metadata.mtime(), metadata.mtime_nsec()),
            ns(metadata.ctime(), metadata.ctime_nsec()),
        ))
    };
    // Check the original directory entry as well as the resolved path. The
    // former rejects existing symlinks. O_NOFOLLOW protects the subsequent open.
    let path = input_path(root, &chunk.path)?;
    let check_name =
        || check(fs::symlink_metadata(&chunk.path).map_err(|_| error("input_unavailable"))?);
    let named = check_name()?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)
        .map_err(|_| error("input_unavailable"))?;
    let check_file = || check(file.metadata().map_err(|_| error("input_unavailable"))?);
    let opened = check_file()?;
    // Node bigint fields are decimal strings. Exact object equality also rejects
    // missing, additional, rounded or non-string identity components.
    let (dev, ino, mtime_ns, ctime_ns) = opened;
    let actual = serde_json::json!({
        "dev": dev.to_string(),
        "ino": ino.to_string(),
        "mtime_ns": mtime_ns.to_string(),
        "ctime_ns": ctime_ns.to_string(),
    });
    if named != opened || &actual != expected {
        return Err(error("chunk_integrity"));
    }
    let assembled = read_assembly(args, cancel, |_| Ok(&file), std::io::sink())?;
    if input_path(root, &chunk.path)? != path || check_name()? != opened || check_file()? != opened
    {
        return Err(error("chunk_integrity"));
    }
    stopped(cancel)?;
    Ok((assembled, actual))
}

/// Verify an immutable managed source without retaining a second archive copy.
pub fn verify_file(root: &Path, path: &Path, expected: &str, cancel: &AtomicBool) -> Result<()> {
    let mut file = File::open(input_path(root, path)?).map_err(|_| error("input_unavailable"))?;
    let mut hash = Sha256::new();
    let mut count = 0u64;
    let mut bytes = [0u8; 64 * 1024];
    loop {
        stopped(cancel)?;
        let n = file.read(&mut bytes).map_err(|_| error("input_read"))?;
        if n == 0 {
            break;
        }
        count += n as u64;
        if count > MAX_INPUT {
            return Err(error("input_limit"));
        }
        hash.update(&bytes[..n]);
    }
    if format!("{:x}", hash.finalize()) != expected {
        return Err(error("source_changed"));
    }
    Ok(())
}
