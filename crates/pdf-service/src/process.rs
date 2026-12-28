use crate::{
    cache::Use,
    error::{Error, Result},
    queue::Permit,
};
use std::{
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

#[derive(Clone)]
pub struct Engine {
    pub info: PathBuf,
    pub text: PathBuf,
    pub image: PathBuf,
    root: PathBuf,
    mode: String,
    helper: Option<PathBuf>,
    reaping: TaskTracker,
}
pub struct RunOptions {
    pub timeout: Duration,
    pub max_output: usize,
    pub stderr_result: bool,
    // Keep the native slot and source alive until the actual process is reaped.
    pub guards: Option<(Permit, Use)>,
}
fn engine_error() -> Error {
    Error::new(
        503,
        "pdf_engine_unavailable",
        "The PDF engine or its required sandbox is unavailable.",
    )
}
impl Engine {
    pub fn from_env() -> Result<Self> {
        let binary = |name: &str, default: &str| -> Result<PathBuf> {
            std::fs::canonicalize(
                std::env::var_os(name)
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from(default)),
            )
            .map_err(|_| engine_error())
        };
        let info = binary("PDFINFO_BIN", "/usr/bin/pdfinfo")?;
        let text = binary("PDFTOTEXT_BIN", "/usr/bin/pdftotext")?;
        let image = binary("PDFTOPPM_BIN", "/usr/bin/pdftoppm")?;
        let root = std::fs::canonicalize(
            std::env::var_os("PDF_TOOL_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/usr")),
        )
        .map_err(|_| engine_error())?;
        if [&info, &text, &image]
            .iter()
            .any(|path| !path.starts_with(&root))
        {
            return Err(engine_error());
        }
        let mode = std::env::var("PDF_SANDBOX_MODE").unwrap_or_else(|_| "local".to_owned());
        if !["local", "container"].contains(&mode.as_str())
            || mode == "container" && !cfg!(target_os = "linux")
        {
            return Err(engine_error());
        }
        let helper = std::env::var_os("FERAE_WINDOWS_SANDBOX_HELPER")
            .or_else(|| std::env::var_os("VIBE_WINDOWS_SANDBOX_HELPER"))
            .map(PathBuf::from);
        Ok(Self {
            info,
            text,
            image,
            root,
            mode,
            helper,
            reaping: TaskTracker::new(),
        })
    }
    pub async fn wait_for_idle(&self) {
        self.reaping.close();
        self.reaping.wait().await;
    }
    fn command(&self, binary: &Path, args: &[String], work: &Path) -> Result<Command> {
        let mut command;
        if self.mode == "container" {
            command = Command::new(binary);
            command.args(args);
        } else if cfg!(target_os = "linux") {
            command = Command::new("/usr/bin/bwrap");
            command.args(["--unshare-all", "--die-with-parent", "--new-session"]);
            for path in [
                Path::new("/usr"),
                Path::new("/bin"),
                Path::new("/sbin"),
                Path::new("/lib"),
                Path::new("/lib64"),
                Path::new("/etc/fonts"),
                Path::new("/etc/ld.so.cache"),
                &self.root,
            ] {
                if path.exists() {
                    command.arg("--ro-bind").arg(path).arg(path);
                }
            }
            command
                .args(["--proc", "/proc", "--dev", "/dev", "--bind"])
                .arg(work)
                .arg(work)
                .arg("--chdir")
                .arg(work)
                .arg("--")
                .arg(binary)
                .args(args);
        } else if cfg!(target_os = "macos") {
            let escaped = |path: &Path| {
                path.to_string_lossy()
                    .replace('\\', "\\\\")
                    .replace('"', "\\\"")
            };
            let profile = format!("(version 1)(deny default)(allow process-fork process-exec sysctl-read)(allow file-read* (subpath \"/System\")(subpath \"/usr\")(subpath \"/bin\")(subpath \"/Library/Fonts\")(subpath \"{}\")(subpath \"{}\")(literal \"/dev/null\")(literal \"/dev/urandom\"))(allow file-write* (subpath \"{}\")(literal \"/dev/null\"))(allow signal (target self))", escaped(&self.root), escaped(work), escaped(work));
            command = Command::new(std::env::current_exe().map_err(|_| engine_error())?);
            command
                .arg("--native-parent-guard")
                .arg(std::process::id().to_string())
                .arg("/usr/bin/sandbox-exec")
                .arg("-p")
                .arg(profile)
                .arg(binary)
                .args(args);
        } else if cfg!(target_os = "windows") {
            command = Command::new(self.helper.as_ref().ok_or_else(engine_error)?);
            command
                .arg("--binary-pipes")
                .arg(work)
                .arg(&self.root)
                .arg(binary)
                .args(args);
        } else {
            return Err(engine_error());
        }
        command
            .env_clear()
            .env("PATH", binary.parent().unwrap_or(&self.root))
            .env("LANG", "C.UTF-8")
            .env("LC_ALL", "C.UTF-8")
            .env("TMPDIR", work.join("tmp"))
            .env("TEMP", work.join("tmp"))
            .env("TMP", work.join("tmp"))
            .env("XDG_CACHE_HOME", work.join("tmp"))
            .env("OMP_THREAD_LIMIT", "1");
        // These paths are supplied by the trusted launcher, never request input.
        for name in [
            "FONTCONFIG_PATH",
            "FONTCONFIG_FILE",
            "LD_LIBRARY_PATH",
            "DYLD_LIBRARY_PATH",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        if cfg!(target_os = "windows") {
            if let Some(root) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", root);
            }
        }
        command
            .current_dir(work)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            command.process_group(0);
            #[cfg(target_os = "linux")]
            let parent_pid = std::process::id() as libc::pid_t;
            // Runs before exec, uses only async-signal-safe libc calls.
            unsafe {
                command.pre_exec(move || {
                    let core = libc::rlimit {
                        rlim_cur: 0,
                        rlim_max: 0,
                    };
                    if libc::setrlimit(libc::RLIMIT_CORE, &core) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    #[cfg(target_os = "linux")]
                    {
                        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0
                            || libc::getppid() != parent_pid
                        {
                            return Err(std::io::Error::from_raw_os_error(libc::ECHILD));
                        }
                        let memory = libc::rlimit {
                            rlim_cur: 1_610_612_736,
                            rlim_max: 1_610_612_736,
                        };
                        if libc::setrlimit(libc::RLIMIT_AS, &memory) != 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                    }
                    Ok(())
                });
            }
        }
        Ok(command)
    }
    pub async fn run(
        &self,
        binary: &Path,
        args: &[String],
        work: &Path,
        options: RunOptions,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>> {
        let started = Instant::now();
        tokio::fs::create_dir_all(work.join("tmp")).await?;
        let child = self
            .command(binary, args, work)?
            .spawn()
            .map_err(|_| engine_error())?;
        let mut child = ReapOnDrop {
            child: Some(child),
            tracker: self.reaping.clone(),
            reaped: false,
            guards: options.guards,
        };
        let mut guard = ProcessGroup {
            pid: child.id(),
            armed: true,
        };
        let stdout = child.stdout.take().ok_or_else(engine_error)?;
        let stderr = child.stderr.take().ok_or_else(engine_error)?;
        let execution = async {
            let (output, diagnostics, status) = tokio::try_join!(
                bounded(stdout, options.max_output),
                diagnostics(stderr),
                async { child.wait().await.map_err(Error::from) },
            )?;
            if !status.success() {
                if String::from_utf8_lossy(&diagnostics).contains("Incorrect password") {
                    return Err(Error::new(
                        422,
                        "pdf_encrypted",
                        "Encrypted PDFs must be unlocked before online processing.",
                    ));
                }
                return Err(Error::new(
                    422,
                    "pdf_processing_failed",
                    "The PDF could not be processed within the available limits.",
                ));
            }
            Ok(if options.stderr_result {
                diagnostics
            } else {
                output
            })
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(Error::cancelled()),
            result = tokio::time::timeout(options.timeout, execution) => result.unwrap_or_else(|_| Err(Error::new(422, "pdf_timeout", "PDF page processing exceeded its time limit."))),
        };
        // A successful parent must not leave descendants running either.
        guard.kill();
        if result.is_err() {
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        child.reaped = true;
        guard.armed = false;
        eprintln!(
            "{}",
            serde_json::json!({
                "event": "pdf_engine_complete",
                "operation": if binary == self.info { "metadata" } else if binary == self.text { "text" } else { "image" },
                "elapsed_ms": started.elapsed().as_secs_f64() * 1000.0,
                "error_code": result.as_ref().err().map(|error| error.code),
            })
        );
        result
    }
}

// Darwin has no PR_SET_PDEATHSIG. A private invocation of this same binary
// watches its verified parent; helper and sandboxed engine share the isolated
// process group created by Engine::command, so request cancellation kills both.
#[cfg(target_os = "macos")]
pub async fn native_parent_guard() -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;
    let args: Vec<_> = std::env::args_os().collect();
    if args
        .get(1)
        .is_none_or(|value| value != "--native-parent-guard")
    {
        return None;
    }
    let expected = args
        .get(2)
        .and_then(|value| value.to_str())
        .and_then(|value| value.parse::<libc::pid_t>().ok());
    let valid = expected.is_some_and(|pid| {
        pid > 1 && unsafe { libc::getppid() == pid && libc::getpgrp() == libc::getpid() }
    }) && args
        .get(3)
        .is_some_and(|value| value == "/usr/bin/sandbox-exec");
    if !valid {
        return Some(2);
    }
    let mut child = match Command::new("/usr/bin/sandbox-exec")
        .args(&args[4..])
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return Some(2),
    };
    let mut clock = tokio::time::interval(Duration::from_millis(100));
    loop {
        tokio::select! {
            status = child.wait() => return Some(status.map(|value| value.code().unwrap_or_else(|| 128 + value.signal().unwrap_or(1))).unwrap_or(2)),
            _ = clock.tick() => {
                if unsafe { libc::getppid() } != expected.unwrap() {
                    // Validation above proves this is our private process group.
                    unsafe { libc::kill(-libc::getpgrp(), libc::SIGKILL); }
                    let _ = child.kill().await;
                    return Some(1);
                }
            }
        }
    }
}
struct ReapOnDrop {
    child: Option<Child>,
    tracker: TaskTracker,
    reaped: bool,
    guards: Option<(Permit, Use)>,
}
impl Deref for ReapOnDrop {
    type Target = Child;
    fn deref(&self) -> &Child {
        self.child.as_ref().unwrap()
    }
}
impl DerefMut for ReapOnDrop {
    fn deref_mut(&mut self) -> &mut Child {
        self.child.as_mut().unwrap()
    }
}
impl Drop for ReapOnDrop {
    fn drop(&mut self) {
        if !self.reaped {
            if let Some(mut child) = self.child.take() {
                let _ = child.start_kill();
                let guards = self.guards.take();
                self.tracker.spawn(async move {
                    let _ = child.wait().await;
                    drop(guards);
                });
            }
        }
    }
}
struct ProcessGroup {
    pid: Option<u32>,
    armed: bool,
}
impl ProcessGroup {
    fn kill(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        #[cfg(not(unix))]
        {
            let _ = self.pid;
        }
    }
}
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if self.armed {
            self.kill();
            eprintln!("{}", serde_json::json!({"event":"pdf_engine_cancelled"}));
        }
    }
}
async fn bounded(mut stream: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = stream.read(&mut buffer).await?;
        if count == 0 {
            return Ok(output);
        }
        if output.len() + count > limit {
            return Err(Error::new(
                413,
                "pdf_output_limit",
                "PDF output exceeds the processing limit.",
            ));
        }
        output.extend_from_slice(&buffer[..count]);
    }
}
async fn diagnostics(mut stream: impl AsyncRead + Unpin) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        let count = stream.read(&mut buffer).await?;
        if count == 0 {
            return Ok(output);
        }
        let keep = count.min(16 * 1024 - output.len());
        output.extend_from_slice(&buffer[..keep]);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::{cache::Store, queue::Queue};
    use std::sync::atomic::Ordering;

    fn engine() -> Engine {
        Engine {
            info: PathBuf::from("/bin/sh"),
            text: PathBuf::from("/bin/sh"),
            image: PathBuf::from("/bin/sh"),
            root: PathBuf::from("/usr"),
            mode: "container".into(),
            helper: None,
            reaping: TaskTracker::new(),
        }
    }
    async fn shell(
        code: &str,
        timeout: Duration,
        limit: usize,
        cancel: &CancellationToken,
    ) -> Result<Vec<u8>> {
        let directory = tempfile::tempdir().unwrap();
        engine()
            .run(
                Path::new("/bin/sh"),
                &["-c".into(), code.into()],
                directory.path(),
                RunOptions {
                    timeout,
                    max_output: limit,
                    stderr_result: false,
                    guards: None,
                },
                cancel,
            )
            .await
    }
    #[tokio::test]
    async fn execution_bounds_stdout_time_and_cancellation() {
        let token = CancellationToken::new();
        let error = shell("printf 123456789", Duration::from_secs(2), 8, &token)
            .await
            .unwrap_err();
        assert_eq!(error.code, "pdf_output_limit");
        let error = shell("exec /bin/sleep 5", Duration::from_millis(30), 1024, &token)
            .await
            .unwrap_err();
        assert_eq!(error.code, "pdf_timeout");
        token.cancel();
        let error = shell("exec /bin/sleep 5", Duration::from_secs(2), 1024, &token)
            .await
            .unwrap_err();
        assert_eq!(error.code, "request_cancelled");
    }
    #[tokio::test]
    async fn kernel_limits_apply_and_inherited_environment_is_removed() {
        let result = shell(
            "ulimit -v; ulimit -c; printf '%s' \"${CARGO_HOME-unset}\"",
            Duration::from_secs(2),
            1024,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(String::from_utf8(result).unwrap(), "1572864\n0\nunset");
        if Path::new("/usr/bin/python3").exists() {
            let result = shell("exec /usr/bin/python3 -c 'try:\n bytearray(2 * 1024 ** 3)\n raise SystemExit(2)\nexcept MemoryError:\n print(\"allocation-limited\")'", Duration::from_secs(2), 1024, &CancellationToken::new()).await.unwrap();
            assert_eq!(result, b"allocation-limited\n");
            let result = shell("exec /usr/bin/python3 -c 'import ctypes; value=ctypes.c_int(); ctypes.CDLL(None).prctl(2, ctypes.byref(value), 0, 0, 0); print(value.value)'", Duration::from_secs(2), 1024, &CancellationToken::new()).await.unwrap();
            assert_eq!(result, b"9\n");
        }
    }
    #[tokio::test]
    async fn encrypted_error_never_exposes_tool_diagnostics() {
        let error = shell(
            "printf 'Command Line Error: Incorrect password secret-path' >&2; exit 1",
            Duration::from_secs(2),
            1024,
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "pdf_encrypted");
        assert!(!error.message.contains("secret-path"));
    }
    #[tokio::test]
    async fn cancelled_request_reaps_child_before_releasing_resources() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(
            directory.path().to_path_buf(),
            1024,
            1,
            Duration::from_secs(60),
        )
        .await
        .unwrap();
        let (mut lease, _) = store.begin_upload(1, "fixture").await.unwrap();
        lease.discard = false;
        lease.source.ready.store(true, Ordering::Release);
        let id = lease.source.id;
        let work = lease.source.directory.clone();
        let pid_file = work.join("pid");
        let queue = Queue::default();
        let permit = queue.acquire(false).await.unwrap();
        let engine = engine();
        let child_engine = engine.clone();
        let task = tokio::spawn(async move {
            child_engine
                .run(
                    Path::new("/bin/sh"),
                    &[
                        "-c".into(),
                        "printf '%s' $$ > pid; exec /bin/sleep 30".into(),
                    ],
                    &work,
                    RunOptions {
                        timeout: Duration::from_secs(40),
                        max_output: 1024,
                        stderr_result: false,
                        guards: Some((permit, lease)),
                    },
                    &CancellationToken::new(),
                )
                .await
        });
        let pid = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(value) = tokio::fs::read_to_string(&pid_file).await {
                    if let Ok(pid) = value.parse::<i32>() {
                        break pid;
                    }
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        engine.wait_for_idle().await;
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        let permit = tokio::time::timeout(Duration::from_secs(1), queue.acquire(false))
            .await
            .unwrap()
            .unwrap();
        let source = store.obtain(id).await.unwrap();
        store.delete(&source.source).await.unwrap();
        drop(permit);
    }
}
