mod cache;
mod error;
mod process;
mod queue;

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use cache::{Source, Store};
use error::{Error, Result};
use futures_util::StreamExt;
use process::{Engine, RunOptions};
use queue::Queue;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    fs,
    io::{AsyncWriteExt, BufWriter},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MIB: u64 = 1024 * 1024;
struct App {
    token: String,
    store: Arc<Store>,
    engine: Engine,
    version: String,
    build_id: String,
    queue: Queue,
    stop: CancellationToken,
    max_source: u64,
}
fn setting(
    name: &str,
    default: u64,
    maximum: u64,
) -> std::result::Result<u64, Box<dyn std::error::Error>> {
    let value = std::env::var(name)
        .ok()
        .map(|value| value.parse::<u64>())
        .transpose()?
        .unwrap_or(default);
    if value == 0 || value > maximum {
        return Err(format!("Invalid {name} resource limit").into());
    }
    Ok(value)
}
fn unauthorized() -> Error {
    Error::new(401, "unauthorized", "PDF service authorization required.")
}
fn not_found() -> Error {
    Error::new(404, "not_found", "PDF service route not found.")
}
fn parse_id(value: &str) -> Result<Uuid> {
    let id = Uuid::parse_str(value).map_err(|_| not_found())?;
    if id.get_version_num() != 4 || id.to_string() != value {
        return Err(not_found());
    }
    Ok(id)
}
async fn policy(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let health = request.method() == Method::GET && request.uri().path() == "/health";
    let authorized = request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|supplied| {
            supplied.len() == app.token.len()
                && bool::from(supplied.as_bytes().ct_eq(app.token.as_bytes()))
        });
    let mut response = if !health && !authorized {
        unauthorized().into_response()
    } else if !health && app.stop.is_cancelled() {
        Error::stopping().into_response()
    } else {
        tokio::select! {
            biased;
            _ = app.stop.cancelled(), if !health => Error::stopping().into_response(),
            response = tokio::time::timeout(Duration::from_secs(15 * 60), next.run(request)) => response.unwrap_or_else(|_| Error::new(408, "request_timeout", "PDF request timed out.").into_response()),
        }
    };
    response.headers_mut().insert(
        "cache-control",
        "private, no-store, no-transform".parse().unwrap(),
    );
    response
        .headers_mut()
        .insert("x-content-type-options", "nosniff".parse().unwrap());
    response
}
async fn health(State(app): State<Arc<App>>) -> Response {
    (if app.stop.is_cancelled() { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK }, Json(json!({ "status": if app.stop.is_cancelled() { "stopping" } else { "ok" }, "engine": "poppler", "engine_version": app.version, "engine_build_id": app.build_id }))).into_response()
}
fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
}
async fn upload(State(app): State<Arc<App>>, headers: HeaderMap, body: Body) -> Result<Response> {
    if !header(&headers, "content-type")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case("application/pdf")
        || !["", "identity"].contains(&header(&headers, "content-encoding"))
    {
        return Err(Error::new(
            415,
            "pdf_content_type",
            "Send an uncompressed application/pdf byte stream.",
        ));
    }
    let raw_size = header(&headers, "content-length");
    let size = raw_size
        .parse::<u64>()
        .ok()
        .filter(|size| *size > 0 && size.to_string() == raw_size)
        .ok_or_else(|| {
            Error::new(
                411,
                "pdf_length_required",
                "A valid Content-Length is required.",
            )
        })?;
    if size > app.max_source {
        return Err(Error::new(
            413,
            "pdf_source_limit",
            "PDF source exceeds the configured 2 GiB limit.",
        ));
    }
    let sha = header(&headers, "x-content-sha256");
    if sha.len() != 64
        || !sha
            .bytes()
            .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
    {
        return Err(Error::new(
            400,
            "pdf_hash_required",
            "A lowercase SHA-256 digest is required.",
        ));
    }
    let (mut lease, existing) = app.store.begin_upload(size, sha).await?;
    let mut file = if existing {
        None
    } else {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        Some(BufWriter::with_capacity(
            256 * 1024,
            options.open(&lease.source.path).await?,
        ))
    };
    let mut stream = body.into_data_stream();
    let mut received = 0_u64;
    let mut hash = Sha256::new();
    let mut leading = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| Error::cancelled())?;
        received += chunk.len() as u64;
        if received > size {
            return Err(Error::new(
                413,
                "pdf_length_mismatch",
                "PDF body exceeds its declared length.",
            ));
        }
        hash.update(&chunk);
        leading.extend_from_slice(&chunk[..chunk.len().min(1024 - leading.len())]);
        if let Some(file) = file.as_mut() {
            file.write_all(&chunk).await?;
            lease.source.received.store(
                received.saturating_sub(file.buffer().len() as u64),
                Ordering::Relaxed,
            );
        }
    }
    if received != size {
        return Err(Error::new(
            400,
            "pdf_length_mismatch",
            "PDF body is shorter than its declared length.",
        ));
    }
    if format!("{:x}", hash.finalize()) != sha {
        return Err(Error::new(
            422,
            "pdf_hash_mismatch",
            "PDF source failed its SHA-256 integrity check.",
        ));
    }
    if !leading.windows(5).any(|window| window == b"%PDF-") {
        return Err(Error::new(
            415,
            "pdf_invalid",
            "The source does not contain a PDF header.",
        ));
    }
    if let Some(file) = file.as_mut() {
        file.flush().await?;
    }
    drop(file);
    lease.source.ready.store(true, Ordering::Release);
    lease.discard = false;
    Ok((
        if existing {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        Json(lease.source.describe(&app.version, &app.build_id)),
    )
        .into_response())
}
#[derive(Default, Deserialize)]
struct Options {
    priority: Option<String>,
}
impl Options {
    fn preview(&self) -> bool {
        self.priority.as_deref() == Some("preview")
    }
}
async fn page_count(app: &App, source: &Source, preview: bool) -> Result<u32> {
    let value = source
        .pages
        .get_or_try_init(|| async {
            let permit = app.queue.acquire(preview).await?;
            let output = app
                .engine
                .run(
                    &app.engine.info,
                    &[
                        "-enc".into(),
                        "UTF-8".into(),
                        source.path.to_string_lossy().into_owned(),
                    ],
                    &source.directory,
                    RunOptions {
                        timeout: Duration::from_secs(30),
                        max_output: 512 * 1024,
                        stderr_result: false,
                        guards: Some((permit, app.store.obtain(source.id).await?)),
                    },
                    &app.stop,
                )
                .await?;
            let text = String::from_utf8_lossy(&output);
            if text.lines().any(|line| {
                line.strip_prefix("Encrypted:")
                    .is_some_and(|value| value.trim().starts_with("yes"))
            }) {
                return Err(Error::new(
                    422,
                    "pdf_encrypted",
                    "Encrypted PDFs must be unlocked before online processing.",
                ));
            }
            let pages = text
                .lines()
                .find_map(|line| {
                    line.strip_prefix("Pages:")
                        .and_then(|value| value.trim().parse::<u32>().ok())
                })
                .filter(|pages| *pages > 0)
                .ok_or_else(|| Error::new(422, "pdf_invalid", "The PDF has no readable pages."))?;
            if pages > 10_000 {
                return Err(Error::new(
                    413,
                    "pdf_page_limit",
                    "PDF page count exceeds the 10000-page limit.",
                ));
            }
            Ok(pages)
        })
        .await?;
    Ok(*value)
}
async fn metadata(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Query(options): Query<Options>,
) -> Result<Json<serde_json::Value>> {
    let lease = app.store.obtain(parse_id(&id)?).await?;
    page_count(&app, &lease.source, options.preview()).await?;
    Ok(Json(lease.source.describe(&app.version, &app.build_id)))
}
async fn delete_source(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let lease = app.store.obtain(parse_id(&id)?).await?;
    app.store.delete(&lease.source).await?;
    Ok(Json(json!({ "deleted": true })))
}
async fn page(
    State(app): State<Arc<App>>,
    Path((id, page, kind)): Path<(String, String, String)>,
    Query(options): Query<Options>,
) -> Result<Response> {
    if !["text", "image"].contains(&kind.as_str()) {
        return Err(not_found());
    }
    let page_number = page
        .parse::<u32>()
        .ok()
        .filter(|number| *number > 0 && number.to_string() == page)
        .ok_or_else(not_found)?;
    let lease = app.store.obtain(parse_id(&id)?).await?;
    let source = &lease.source;
    if page_number > page_count(&app, source, options.preview()).await? {
        return Err(Error::new(404, "pdf_page_not_found", "PDF page not found."));
    }
    let text = kind == "text";
    let mut args = vec!["-f".into(), page.clone(), "-l".into(), page];
    if text {
        args.extend(["-bbox-layout", "-cropbox", "-enc", "UTF-8"].map(String::from));
    } else {
        args.extend(
            [
                "-singlefile",
                "-cropbox",
                "-scale-to",
                "2048",
                "-jpeg",
                "-jpegopt",
                "quality=85",
            ]
            .map(String::from),
        );
    }
    args.push(source.path.to_string_lossy().into_owned());
    if text {
        args.push("-".into());
    }
    let permit = app.queue.acquire(options.preview()).await?;
    let bytes = app
        .engine
        .run(
            if text {
                &app.engine.text
            } else {
                &app.engine.image
            },
            &args,
            &source.directory,
            RunOptions {
                timeout: Duration::from_secs(45),
                max_output: if text { 8 } else { 16 } * MIB as usize,
                stderr_result: false,
                guards: Some((permit, app.store.obtain(source.id).await?)),
            },
            &app.stop,
        )
        .await?;
    if !text && (!bytes.starts_with(&[0xff, 0xd8]) || !bytes.ends_with(&[0xff, 0xd9])) {
        return Err(Error::new(
            422,
            "pdf_image_invalid",
            "The PDF engine did not produce a valid page image.",
        ));
    }
    let mut response = bytes.into_response();
    response.headers_mut().insert(
        "content-type",
        if text {
            "application/xml; charset=utf-8"
        } else {
            "image/jpeg"
        }
        .parse()
        .unwrap(),
    );
    response.headers_mut().insert(
        "x-pdf-engine-version",
        app.version
            .parse()
            .map_err(|_| Error::new(500, "pdf_engine_version", "Invalid PDF engine version."))?,
    );
    response
        .headers_mut()
        .insert("x-pdf-engine-build-id", app.build_id.parse().unwrap());
    Ok(response)
}
async fn run() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let token = match std::env::var_os("PDF_SERVICE_TOKEN_FILE").filter(|value| !value.is_empty()) {
        Some(path) => fs::read_to_string(path).await?.trim().to_owned(),
        None => std::env::var("PDF_SERVICE_TOKEN")?,
    };
    if token.len() < 32 {
        return Err("PDF service token must contain at least 32 characters".into());
    }
    let max_cache = setting("PDF_CACHE_BYTES", 4 * 1024 * MIB, u64::MAX / 2)?;
    let max_source =
        setting("PDF_MAX_SOURCE_BYTES", 2 * 1024 * MIB, 2 * 1024 * MIB)?.min(max_cache);
    let idle = Duration::from_millis(setting("PDF_CACHE_IDLE_MS", 30 * 60_000, u64::MAX / 2)?);
    let directory = std::env::var_os("PDF_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/lib/ferae-pdf"));
    let store = Store::open(
        directory,
        max_cache,
        setting("PDF_CACHE_SOURCES", 2, 16)? as usize,
        idle,
    )
    .await?;
    let engine = Engine::from_env()?;
    let stop = CancellationToken::new();
    let probe = store.create_workspace().await?;
    let output = engine
        .run(
            &engine.info,
            &["-v".into()],
            &probe,
            RunOptions {
                timeout: Duration::from_secs(5),
                max_output: 16 * 1024,
                stderr_result: true,
                guards: None,
            },
            &stop,
        )
        .await;
    fs::remove_dir_all(&probe).await?;
    let output = output?;
    let version = String::from_utf8_lossy(&output)
        .lines()
        .find_map(|line| line.strip_prefix("pdfinfo version "))
        .filter(|value| {
            !value.is_empty()
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b".+~-_".contains(&byte))
        })
        .ok_or("Could not determine Poppler version")?
        .to_owned();
    let build_id = if let Ok(value) = std::env::var("PDF_ENGINE_BUILD_ID") {
        value
    } else if let Some(path) =
        std::env::var_os("PDF_ENGINE_BUILD_ID_FILE").filter(|value| !value.is_empty())
    {
        fs::read_to_string(path).await?.trim().to_owned()
    } else {
        // Unmanaged tools have no reviewed artifact manifest. Invalidate remote
        // page caches after a restart rather than guessing library identity.
        format!("unmanaged-{}", Uuid::new_v4())
    };
    if build_id.is_empty()
        || build_id.len() > 96
        || !build_id
            .bytes()
            .all(|value| value.is_ascii_alphanumeric() || b"._+-".contains(&value))
    {
        return Err("Invalid PDF engine build identity".into());
    }
    let app = Arc::new(App {
        token,
        store,
        engine,
        version,
        build_id,
        queue: Queue::default(),
        stop,
        max_source,
    });
    let housekeeper_app = app.clone();
    let housekeeping = tokio::spawn(async move {
        let mut interval = tokio::time::interval(idle.min(Duration::from_secs(30)));
        loop {
            tokio::select! { _ = housekeeper_app.stop.cancelled() => break, _ = interval.tick() => { let _ = housekeeper_app.store.expire().await; } }
        }
    });
    let router = Router::new()
        .route("/health", get(health))
        .route("/sources", post(upload))
        .route("/sources/{id}", get(metadata).delete(delete_source))
        .route("/sources/{id}/pages/{page}/{kind}", get(page))
        .fallback(|| async { not_found() })
        .method_not_allowed_fallback(|| async {
            Error::new(405, "method_not_allowed", "Method not allowed.")
        })
        .layer(DefaultBodyLimit::disable())
        .layer(middleware::from_fn_with_state(app.clone(), policy))
        .with_state(app.clone());
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = setting("PORT", 8082, 65535)?;
    let listener = tokio::net::TcpListener::bind((host.as_str(), port as u16)).await?;
    eprintln!("ferae-pdf-service ready");
    let signal_app = app.clone();
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            #[cfg(unix)]
            {
                let mut terminate =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                        .expect("SIGTERM handler");
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
            }
            #[cfg(not(unix))]
            {
                let _ = tokio::signal::ctrl_c().await;
            }
            signal_app.queue.close();
            signal_app.stop.cancel();
        })
        .await?;
    housekeeping.await?;
    app.engine.wait_for_idle().await;
    app.store.clear().await?;
    Ok(())
}
#[tokio::main(worker_threads = 2)]
async fn main() {
    #[cfg(target_os = "macos")]
    if let Some(code) = process::native_parent_guard().await {
        std::process::exit(code);
    }
    if let Err(error) = run().await {
        eprintln!("PDF service startup or shutdown failed: {error}");
        std::process::exit(1);
    }
}
