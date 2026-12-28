use crate::error::{Error, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::{
    fs,
    sync::{Mutex as AsyncMutex, OnceCell},
};
use uuid::Uuid;

const OWNER: &str = "vibe-pdf-source-v1";
pub struct Source {
    pub id: Uuid,
    pub directory: PathBuf,
    pub path: PathBuf,
    pub size: u64,
    pub sha256: String,
    pub received: AtomicU64,
    pub ready: AtomicBool,
    pub pages: OnceCell<u32>,
    refs: AtomicUsize,
    touched: Mutex<Instant>,
}
impl Source {
    pub fn describe(&self, engine: &str, build_id: &str) -> Value {
        let mut value = json!({ "source_id": self.id, "size": self.size, "sha256": self.sha256, "engine_version": engine, "engine_build_id": build_id });
        if let Some(pages) = self.pages.get() {
            value["pages"] = json!(pages);
        }
        value
    }
}
pub struct Store {
    pub directory: PathBuf,
    max_bytes: u64,
    max_sources: usize,
    idle: Duration,
    sources: AsyncMutex<HashMap<Uuid, Arc<Source>>>,
    _lock: std::fs::File,
}
pub struct Use {
    pub source: Arc<Source>,
    store: Arc<Store>,
    pub discard: bool,
}
impl Drop for Use {
    fn drop(&mut self) {
        *self.source.touched.lock().unwrap() = Instant::now();
        self.source.refs.fetch_sub(1, Ordering::AcqRel);
        if self.discard {
            let store = self.store.clone();
            let id = self.source.id;
            tokio::spawn(async move {
                let _ = store.discard(id).await;
            });
        }
    }
}
async fn private_directory(path: &Path) -> Result<()> {
    fs::create_dir_all(path).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).await?;
    }
    Ok(())
}
impl Store {
    pub async fn create_workspace(&self) -> Result<PathBuf> {
        let directory =
            self.directory
                .join(format!("source-{}-{}", Uuid::new_v4(), Uuid::new_v4()));
        fs::create_dir(&directory).await?;
        if let Err(error) = private_directory(&directory).await {
            let _ = fs::remove_dir_all(&directory).await;
            return Err(error);
        }
        if let Err(error) = fs::write(directory.join(".owner"), OWNER).await {
            let _ = fs::remove_dir_all(&directory).await;
            return Err(error.into());
        }
        Ok(directory)
    }
    pub async fn open(
        directory: PathBuf,
        max_bytes: u64,
        max_sources: usize,
        idle: Duration,
    ) -> Result<Arc<Self>> {
        private_directory(&directory).await?;
        let directory = fs::canonicalize(directory).await?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(directory.join(".service.lock"))?;
        fs2::FileExt::try_lock_exclusive(&lock).map_err(|_| {
            Error::new(
                503,
                "pdf_cache_locked",
                "Another PDF service owns this cache directory.",
            )
        })?;
        let mut entries = fs::read_dir(&directory).await?;
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            let owned_name = name
                .strip_prefix("source-")
                .and_then(|tail| tail.get(..36))
                .is_some_and(|id| Uuid::parse_str(id).is_ok());
            if owned_name
                && entry.file_type().await?.is_dir()
                && fs::read_to_string(entry.path().join(".owner"))
                    .await
                    .unwrap_or_default()
                    == OWNER
            {
                fs::remove_dir_all(entry.path()).await?;
            }
        }
        Ok(Arc::new(Self {
            directory,
            max_bytes,
            max_sources,
            idle,
            sources: AsyncMutex::new(HashMap::new()),
            _lock: lock,
        }))
    }
    pub async fn begin_upload(self: &Arc<Self>, size: u64, sha256: &str) -> Result<(Use, bool)> {
        let mut sources = self.sources.lock().await;
        if let Some(source) = sources.values().find(|source| {
            source.ready.load(Ordering::Acquire)
                && source.size == size
                && source.sha256 == sha256
                && (source.refs.load(Ordering::Acquire) > 0
                    || source.touched.lock().unwrap().elapsed() < self.idle)
        }) {
            eprintln!("{}", json!({ "event": "pdf_cache_hit" }));
            source.refs.fetch_add(1, Ordering::AcqRel);
            return Ok((
                Use {
                    source: source.clone(),
                    store: self.clone(),
                    discard: false,
                },
                true,
            ));
        }
        while sources.len() >= self.max_sources
            || sources.values().map(|source| source.size).sum::<u64>() + size > self.max_bytes
        {
            let oldest = sources
                .values()
                .filter(|source| source.refs.load(Ordering::Acquire) == 0)
                .min_by_key(|source| *source.touched.lock().unwrap())
                .map(|source| source.id)
                .ok_or_else(|| {
                    Error::new(
                        503,
                        "pdf_cache_busy",
                        "PDF sources are in use; retry shortly.",
                    )
                })?;
            if let Some(source) = sources.get(&oldest) {
                fs::remove_dir_all(&source.directory).await?;
            }
            sources.remove(&oldest);
            eprintln!("{}", json!({ "event": "pdf_cache_eviction" }));
        }
        let pending = sources
            .values()
            .filter(|source| !source.ready.load(Ordering::Acquire))
            .map(|source| {
                source
                    .size
                    .saturating_sub(source.received.load(Ordering::Relaxed))
            })
            .sum::<u64>();
        if fs2::available_space(&self.directory)?
            < size
                .saturating_add(pending)
                .saturating_add(64 * 1024 * 1024)
        {
            return Err(Error::new(
                507,
                "pdf_disk_full",
                "Insufficient working space for this PDF.",
            ));
        }
        let id = Uuid::new_v4();
        let directory = self.create_workspace().await?;
        let source = Arc::new(Source {
            id,
            path: directory.join("input.pdf"),
            directory,
            size,
            sha256: sha256.to_owned(),
            received: AtomicU64::new(0),
            ready: AtomicBool::new(false),
            refs: AtomicUsize::new(1),
            touched: Mutex::new(Instant::now()),
            pages: OnceCell::new(),
        });
        sources.insert(id, source.clone());
        Ok((
            Use {
                source,
                store: self.clone(),
                discard: true,
            },
            false,
        ))
    }
    pub async fn obtain(self: &Arc<Self>, id: Uuid) -> Result<Use> {
        let sources = self.sources.lock().await;
        let source = sources
            .get(&id)
            .filter(|source| {
                source.ready.load(Ordering::Acquire)
                    && (source.refs.load(Ordering::Acquire) > 0
                        || source.touched.lock().unwrap().elapsed() < self.idle)
            })
            .ok_or_else(|| {
                Error::new(
                    404,
                    "source_expired",
                    "PDF source expired; transfer the original again.",
                )
            })?;
        source.refs.fetch_add(1, Ordering::AcqRel);
        *source.touched.lock().unwrap() = Instant::now();
        Ok(Use {
            source: source.clone(),
            store: self.clone(),
            discard: false,
        })
    }
    pub async fn delete(&self, source: &Source) -> Result<()> {
        let mut sources = self.sources.lock().await;
        if source.refs.load(Ordering::Acquire) > 1 {
            return Err(Error::new(
                409,
                "source_in_use",
                "PDF source is currently in use.",
            ));
        }
        fs::remove_dir_all(&source.directory).await?;
        sources.remove(&source.id);
        Ok(())
    }
    async fn discard(&self, id: Uuid) -> Result<()> {
        let mut sources = self.sources.lock().await;
        if let Some(source) = sources.get(&id) {
            fs::remove_dir_all(&source.directory).await?;
        }
        sources.remove(&id);
        Ok(())
    }
    pub async fn expire(&self) -> Result<()> {
        let mut sources = self.sources.lock().await;
        let ids: Vec<_> = sources
            .values()
            .filter(|source| {
                source.refs.load(Ordering::Acquire) == 0
                    && (!source.ready.load(Ordering::Acquire)
                        || source.touched.lock().unwrap().elapsed() >= self.idle)
            })
            .map(|source| source.id)
            .collect();
        for id in ids {
            if let Some(source) = sources.get(&id) {
                fs::remove_dir_all(&source.directory).await?;
            }
            sources.remove(&id);
        }
        Ok(())
    }
    pub async fn clear(&self) -> Result<()> {
        let mut sources = self.sources.lock().await;
        for source in sources.values() {
            fs::remove_dir_all(&source.directory).await?;
        }
        sources.clear();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn startup_cleanup_requires_owner_marker_and_rejects_shared_cache() {
        let directory = tempfile::tempdir().unwrap();
        let stale = directory
            .path()
            .join(format!("source-{}-stale", Uuid::new_v4()));
        let foreign = directory
            .path()
            .join(format!("source-{}-foreign", Uuid::new_v4()));
        fs::create_dir(&stale).await.unwrap();
        fs::write(stale.join(".owner"), OWNER).await.unwrap();
        fs::create_dir(&foreign).await.unwrap();
        fs::write(foreign.join("keep"), "foreign data")
            .await
            .unwrap();
        fs::create_dir(directory.path().join("probe"))
            .await
            .unwrap();
        let store = Store::open(
            directory.path().to_path_buf(),
            1024,
            1,
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert!(!stale.exists());
        assert!(foreign.join("keep").exists());
        assert!(directory.path().join("probe").exists());
        assert_eq!(
            Store::open(
                directory.path().to_path_buf(),
                1024,
                1,
                Duration::from_secs(1)
            )
            .await
            .err()
            .unwrap()
            .code,
            "pdf_cache_locked"
        );
        drop(store);
        assert!(Store::open(
            directory.path().to_path_buf(),
            1024,
            1,
            Duration::from_secs(1)
        )
        .await
        .is_ok());
    }
    #[tokio::test]
    async fn reservations_protect_active_sources_and_cleanup_owns_only_its_files() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("keep"), "user data")
            .await
            .unwrap();
        let store = Store::open(
            directory.path().to_path_buf(),
            1024,
            1,
            Duration::from_millis(5),
        )
        .await
        .unwrap();
        let (mut first, _) = store.begin_upload(100, "first").await.unwrap();
        first.source.ready.store(true, Ordering::Release);
        first.discard = false;
        assert_eq!(
            store.begin_upload(100, "second").await.err().unwrap().code,
            "pdf_cache_busy"
        );
        let id = first.source.id;
        drop(first);
        let (second, _) = store.begin_upload(100, "second").await.unwrap();
        assert_eq!(store.obtain(id).await.err().unwrap().code, "source_expired");
        drop(second);
        tokio::task::yield_now().await;
        store.clear().await.unwrap();
        assert_eq!(
            fs::read_to_string(directory.path().join("keep"))
                .await
                .unwrap(),
            "user data"
        );
    }
}
