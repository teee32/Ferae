use ferae_processing_core::{
    artifacts, epub, error, files, pdf, structure, text, Result, ENGINE_VERSION, MAX_FRAME_BYTES,
    PROTOCOL_VERSION,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};

#[derive(Clone, Deserialize)]
struct Request {
    protocol_version: u32,
    request_id: String,
    operation: String,
    attempt: u32,
    source_fingerprint: String,
    source_identity: String,
    engine_version: String,
    input: Option<PathBuf>,
    input_bytes: Option<usize>,
    strings_bytes: Option<usize>,
    output_directory: Option<PathBuf>,
    #[serde(default)]
    diagnostics: bool,
    #[serde(default)]
    inline_rows: bool,
}

impl Request {
    fn valid_transport(&self) -> bool {
        (!self.inline_rows || self.operation == "bind_structure_artifacts_v1")
            && self.input.is_some() != self.input_bytes.is_some()
            && self.input_bytes.is_none_or(|n| n <= MAX_FRAME_BYTES)
            && self.strings_bytes.is_none_or(|n| {
                n <= MAX_FRAME_BYTES && self.operation == "bind_structure_artifacts_v1"
            })
            && self.output_directory.is_some()
                == (self.input_bytes.is_some() && self.operation.ends_with("_artifacts_v1"))
    }
    fn directory(&self, root: &Path) -> Result<PathBuf> {
        if let Some(path) = &self.input {
            return path
                .parent()
                .map(Path::to_path_buf)
                .ok_or_else(|| error("input_scope"));
        }
        // Pipe requests have no input path. Only a direct, managed scratch
        // child of the verified root may receive their output artifacts.
        let directory = self
            .output_directory
            .as_ref()
            .and_then(|path| path.canonicalize().ok())
            .ok_or_else(|| error("input_scope"))?;
        if directory.parent() != Some(root)
            || !directory
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with(".processing-"))
        {
            return Err(error("input_scope"));
        }
        Ok(directory)
    }
}

async fn read_frame(
    reader: &mut (impl AsyncRead + Unpin),
    length: Option<usize>,
) -> std::io::Result<Option<Vec<u8>>> {
    let Some(length) = length else {
        return Ok(None);
    };
    // Length has already been checked by valid_transport before allocation.
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).await?;
    Ok(Some(bytes))
}

#[derive(Deserialize)]
struct AssemblyRequest {
    #[serde(flatten)]
    args: files::Assembly,
    #[serde(default, deserialize_with = "requested_chunk")]
    verified_chunk_v1: Option<Value>,
}

// Only an absent field may select ordinary assembly. Reject explicit null.
fn requested_chunk<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<Value>, D::Error> {
    let identity = Value::deserialize(input)?;
    if !identity.is_object() {
        return Err(serde::de::Error::custom("invalid chunk identity"));
    }
    Ok(Some(identity))
}

fn elapsed(timer: Option<Instant>) -> Duration {
    timer.map_or(Duration::ZERO, |at| at.elapsed())
}
fn event(r: &Request, kind: &str, seq: usize, payload: Value) -> Value {
    json!({"protocol_version":PROTOCOL_VERSION,"engine_version":ENGINE_VERSION,"request_id":r.request_id,"attempt":r.attempt,"source_fingerprint":r.source_fingerprint,"source_identity":r.source_identity,"kind":kind,"sequence":seq,"payload":payload})
}
fn execute(
    root: PathBuf,
    r: Request,
    cancel: Arc<AtomicBool>,
    tx: mpsc::Sender<Value>,
    inline: Option<Vec<u8>>,
    strings: Option<Vec<u8>>,
) -> Result<()> {
    let started = r.diagnostics.then(Instant::now);
    let maximum = if r.operation == "split_utf16_source_v1" {
        files::MAX_INPUT * 2
    } else {
        files::MAX_INPUT
    };
    files::stopped(&cancel)?;
    let (input, utf16) = match (inline, &r.input) {
        (Some(bytes), None) => {
            if files::hex_hash(&bytes) != r.source_fingerprint {
                return Err(error("source_changed"));
            }
            (bytes, None)
        }
        (None, Some(path))
            if matches!(
                r.operation.as_str(),
                "split_utf16" | "split_utf16_source_v1"
            ) =>
        {
            let units =
                files::read_verified_utf16(&root, path, &r.source_fingerprint, &cancel, maximum)?;
            (Vec::new(), Some(units))
        }
        (None, Some(path)) => (
            files::read_verified_limit(&root, path, &r.source_fingerprint, &cancel, maximum)?,
            None,
        ),
        _ => return Err(error("input_invalid")),
    };
    let input_time = elapsed(started);
    let mut output_time = Duration::ZERO;
    let mut rows_time = Duration::ZERO;
    let mut decode_time = Duration::ZERO;
    let mut sync_time = Duration::ZERO;
    let kernel_time;
    tx.blocking_send(event(
        &r,
        "progress",
        0,
        json!({"stage":"processing","fraction":0}),
    ))
    .map_err(|_| error("request_cancelled"))?;
    let mut sequence = 1;
    let mut result_count = 0;
    let mut result_hash = Sha256::new();
    let mut emit = |payload: Value| -> Result<()> {
        let output_started = r.diagnostics.then(Instant::now);
        files::stopped(&cancel)?;
        let serialized = serde_json::to_string(&payload).map_err(|_| error("output_invalid"))?;
        result_count += payload.as_array().map_or(1, |a| a.len());
        result_hash.update(serialized.as_bytes());
        result_hash.update(b"\n");
        if serialized.len() < MAX_FRAME_BYTES / 2 {
            tx.blocking_send(event(&r, "batch", sequence, payload))
                .map_err(|_| error("request_cancelled"))?;
            sequence += 1;
        } else {
            let mut start = 0;
            while start < serialized.len() {
                files::stopped(&cancel)?;
                let mut end = (start + MAX_FRAME_BYTES / 4).min(serialized.len());
                while !serialized.is_char_boundary(end) {
                    end -= 1;
                }
                tx.blocking_send(event(
                    &r,
                    "fragment",
                    sequence,
                    json!({"text":&serialized[start..end],"final":end==serialized.len()}),
                ))
                .map_err(|_| error("request_cancelled"))?;
                sequence += 1;
                start = end;
            }
        }
        output_time += elapsed(output_started);
        Ok(())
    };
    let count = match r.operation.as_str() {
        "split_utf16" | "split_utf16_source_v1" => {
            if !input.len().is_multiple_of(2) {
                return Err(error("input_encoding"));
            }
            let units = match utf16 {
                Some(units) => units,
                None => {
                    let decode_started = r.diagnostics.then(Instant::now);
                    let units = input
                        .chunks_exact(2)
                        .map(|v| u16::from_le_bytes([v[0], v[1]]))
                        .collect();
                    decode_time = elapsed(decode_started);
                    units
                }
            };
            let before = r.diagnostics.then(Instant::now);
            let result = text::split_text(&units, 1800)?;
            kernel_time = elapsed(before);
            let count = result.len();
            for batch in result.chunks(128) {
                emit(json!(batch))?;
            }
            count
        }
        "bind_structure" => {
            #[derive(Deserialize)]
            struct Input {
                ranges: Vec<structure::Range>,
                blocks: Vec<structure::Block>,
            }
            let body: Input = serde_json::from_slice(&input).map_err(|_| error("input_invalid"))?;
            let before = r.diagnostics.then(Instant::now);
            let result = structure::bind(body.ranges, body.blocks)?;
            kernel_time = elapsed(before);
            let count = result.len();
            for row in result {
                emit(json!([row]))?;
            }
            count
        }
        "epub" | "epub_artifacts_v1" => {
            fn capture_structure_default() -> bool {
                true
            }
            #[derive(Deserialize)]
            struct Input {
                path: PathBuf,
                sha256: String,
                #[serde(default = "capture_structure_default")]
                capture_structure: bool,
            }
            let body: Input = serde_json::from_slice(&input).map_err(|_| error("input_invalid"))?;
            files::verify_file(&root, &body.path, &body.sha256, &cancel)?;
            if r.operation == "epub_artifacts_v1" {
                let directory = r.directory(&root)?;
                let mut output =
                    artifacts::RowWriter::create(&root, &directory, true, 200_000, 64 * 1024)?;
                let kernel_start = r.diagnostics.then(Instant::now);
                let count =
                    epub::parse(&root, &body.path, &cancel, body.capture_structure, |row| {
                        let before = r.diagnostics.then(Instant::now);
                        output.push(row, &cancel)?;
                        rows_time += elapsed(before);
                        Ok(())
                    })?;
                kernel_time = elapsed(kernel_start).saturating_sub(rows_time);
                let before = r.diagnostics.then(Instant::now);
                let result = output.finish()?;
                rows_time += elapsed(before);
                emit(result)?;
                count
            } else {
                let before = r.diagnostics.then(Instant::now);
                let count =
                    epub::parse(&root, &body.path, &cancel, body.capture_structure, |row| {
                        emit(json!([row]))
                    })?;
                kernel_time = elapsed(before).saturating_sub(output_time);
                count
            }
        }
        "bind_structure_artifacts_v1" => {
            let directory = r.directory(&root)?;
            let mut output = artifacts::RowWriter::create_with_inline(
                &root,
                &directory,
                false,
                100_000,
                16 * 1024 * 1024,
                r.inline_rows,
            )?;
            let kernel_start = r.diagnostics.then(Instant::now);
            let count =
                structure::bind_artifacts_with_pool(&root, &input, strings, &cancel, |row| {
                    let before = r.diagnostics.then(Instant::now);
                    output.push(json!(row), &cancel)?;
                    rows_time += elapsed(before);
                    Ok(())
                })?;
            kernel_time = elapsed(kernel_start).saturating_sub(rows_time);
            let before = r.diagnostics.then(Instant::now);
            let result = output.finish()?;
            rows_time += elapsed(before);
            emit(result)?;
            count
        }
        "pdf_page" => {
            #[derive(Deserialize)]
            struct Input {
                xml: String,
            }
            let body: Input = serde_json::from_slice(&input).map_err(|_| error("input_invalid"))?;
            let before = r.diagnostics.then(Instant::now);
            let page = pdf::parse(&body.xml, &cancel)?;
            kernel_time = elapsed(before);
            emit(
                json!([{"kind":"page","width":page.width.to_string(),"height":page.height.to_string()}]),
            )?;
            for words in page.words.chunks(128) {
                let rows:Vec<_>=words.iter().map(|word|json!({"kind":"word","text":word.text,"rect":word.rect.map(|n|n.to_string()),"line":word.line,"block":word.block})).collect();
                emit(json!(rows))?;
            }
            page.words.len() + 1
        }
        "pdf_block_indices_v1" => {
            #[derive(Deserialize)]
            #[serde(untagged)]
            enum Text {
                String(String),
                Units(Vec<u16>),
            }
            #[derive(Deserialize)]
            struct InputWord {
                text: Text,
                line: usize,
                block: usize,
            }
            let input: Vec<InputWord> =
                serde_json::from_slice(&input).map_err(|_| error("input_invalid"))?;
            let words: Vec<_> = input
                .into_iter()
                .enumerate()
                .map(|(index, word)| pdf::Word {
                    text: match word.text {
                        Text::String(s) => s.encode_utf16().collect(),
                        Text::Units(units) => units,
                    },
                    rect: index,
                    line: word.line,
                    block: word.block,
                })
                .collect();
            let before = r.diagnostics.then(Instant::now);
            let blocks = pdf::blocks(&words, &cancel)?;
            kernel_time = elapsed(before);
            for batch in blocks.chunks(128) {
                let rows: Vec<_> = batch
                    .iter()
                    .map(|block| {
                        let text = String::from_utf16(&block.text)
                            .map_or_else(|_| json!(block.text), |text| json!(text));
                        json!({"text": text, "words": block.rects})
                    })
                    .collect();
                emit(json!(rows))?;
            }
            blocks.len()
        }
        "pdf_blocks" => {
            #[derive(Deserialize)]
            struct Word {
                text: Vec<u16>,
                rect: [String; 4],
                line: usize,
                block: usize,
            }
            #[derive(Deserialize)]
            struct Input {
                words: Vec<Word>,
            }
            let body: Input = serde_json::from_slice(&input).map_err(|_| error("input_invalid"))?;
            let words = body
                .words
                .into_iter()
                .map(|word| {
                    let mut rect = [0.0; 4];
                    for (i, n) in word.rect.iter().enumerate() {
                        rect[i] = n.parse::<f64>().map_err(|_| error("input_invalid"))?;
                        if !rect[i].is_finite() || !(0.0..=1.0).contains(&rect[i]) {
                            return Err(error("input_invalid"));
                        }
                    }
                    Ok(pdf::Word {
                        text: word.text,
                        rect,
                        line: word.line,
                        block: word.block,
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let before = r.diagnostics.then(Instant::now);
            let blocks = pdf::blocks(&words, &cancel)?;
            kernel_time = elapsed(before);
            for rows in blocks.chunks(128) {
                let rows:Vec<_>=rows.iter().map(|block|json!({"text":block.text,"rects":block.rects.iter().map(|rect|rect.map(|n|n.to_string())).collect::<Vec<_>>()})).collect();
                emit(json!(rows))?;
            }
            blocks.len()
        }
        "assemble" => {
            let request: AssemblyRequest =
                serde_json::from_slice(&input).map_err(|_| error("input_invalid"))?;
            let before = r.diagnostics.then(Instant::now);
            let (result, identity) = match request.verified_chunk_v1 {
                None => (
                    files::assemble_with_sync_time(
                        &root,
                        request.args,
                        &cancel,
                        r.diagnostics.then_some(&mut sync_time),
                    )?,
                    None,
                ),
                #[cfg(target_os = "linux")]
                Some(expected) => {
                    let (result, actual) =
                        files::verify_chunk(&root, &request.args, &expected, &cancel)?;
                    (result, Some(actual))
                }
                #[cfg(not(target_os = "linux"))]
                Some(_) => return Err(error("input_invalid")),
            };
            kernel_time = elapsed(before).saturating_sub(sync_time);
            let mut payload = serde_json::to_value(result).map_err(|_| error("output_invalid"))?;
            if let Some(actual) = identity {
                payload["verified_chunk_v1"] = actual;
            }
            emit(payload)?;
            1
        }
        _ => return Err(error("unsupported_operation")),
    };
    files::stopped(&cancel)?;
    let mut complete = json!({"count":count,"batch_count":sequence,"result_count":result_count,"result_sha256":format!("{:x}",result_hash.finalize())});
    if r.diagnostics {
        let output = output_time + rows_time;
        let other = elapsed(started)
            .saturating_sub(input_time + decode_time + output + sync_time + kernel_time);
        let mut timings = json!({
            "rust_input": input_time.as_nanos(), "rust_other": other.as_nanos(),
            "rust_kernel": kernel_time.as_nanos(), "rust_output": output.as_nanos()
        });
        if matches!(
            r.operation.as_str(),
            "split_utf16" | "split_utf16_source_v1"
        ) && r.input_bytes.is_some()
        {
            timings["rust_decode"] = json!(decode_time.as_nanos());
        }
        if r.operation == "assemble" {
            timings["rust_sync"] = json!(sync_time.as_nanos());
        }
        complete["timings_ns"] = timings;
    }
    tx.blocking_send(event(&r, "complete", sequence, complete))
        .map_err(|_| error("request_cancelled"))?;
    Ok(())
}
// The only CPU kernel is already isolated on spawn_blocking. Avoid spawning
// another Tokio scheduler thread per visible host core for every pool slot.
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() != 3 || args[1] != "--root" {
        return Err("Expected --root DIRECTORY".into());
    }
    let root = PathBuf::from(&args[2]).canonicalize()?;
    if !root.is_dir() {
        return Err("Invalid root".into());
    }
    let mut input = BufReader::new(tokio::io::stdin());
    let mut output = tokio::io::stdout();
    let ready = json!({"kind":"ready","protocol_version":PROTOCOL_VERSION,"engine_version":ENGINE_VERSION,"operations":["split_utf16","bind_structure","assemble","epub","pdf_page","pdf_blocks","pdf_block_indices_v1","epub_artifacts_v1","bind_structure_artifacts_v1","split_utf16_source_v1"],"transports":["pipe_input_v1","inline_rows_v1"],"max_frame_bytes":MAX_FRAME_BYTES});
    output.write_all(format!("{ready}\n").as_bytes()).await?;
    output.flush().await?;
    let (tx, mut events) = mpsc::channel::<Value>(1);
    let mut active: Option<(Request, Arc<AtomicBool>)> = None;
    let mut line = Vec::new();
    loop {
        tokio::select! {
            read=async {
                loop {
                    let available=input.fill_buf().await?;
                    if available.is_empty(){return Ok::<_,std::io::Error>(false);}
                    let n=available.iter().position(|b|*b==b'\n').map_or(available.len(),|i|i+1);
                    if line.len()+n>MAX_FRAME_BYTES{return Err(std::io::Error::other("frame_limit"));}
                    let done=available[n-1]==b'\n';line.extend_from_slice(&available[..n]);input.consume(n);
                    if done{return Ok(true);}
                }
            }=>{
                match read {Ok(true)=>{},_=>{if let Some((_,c))=&active{c.store(true,Ordering::Relaxed);}break;}}
                let command:Value=match serde_json::from_slice(&line){Ok(v)=>v,Err(_)=>break};line.clear();
                if command["operation"]=="cancel"{
                    if let Some((r,c))=&active{if command["request_id"]==r.request_id{c.store(true,Ordering::Relaxed);}}
                    continue;
                }
                let r:Request=match serde_json::from_value(command){Ok(v)=>v,Err(_)=>break};
                if r.request_id.is_empty()||r.request_id.len()>128||r.attempt==0||r.protocol_version!=PROTOCOL_VERSION||r.engine_version!=ENGINE_VERSION||r.source_fingerprint.len()!=64||!r.source_fingerprint.bytes().all(|c|c.is_ascii_hexdigit())||r.source_identity.is_empty()||r.source_identity.len()>128{break;}
                if !r.valid_transport() { break; }
                // A cancel command is a separate line following the complete
                // bounded request. Never interpret payload newlines as commands.
                let inline = match read_frame(&mut input, r.input_bytes).await {
                    Ok(data) => data, Err(_) => break,
                };
                let strings = match read_frame(&mut input, r.strings_bytes).await {
                    Ok(data) => data, Err(_) => break,
                };
                if active.is_some(){output.write_all(format!("{}\n",event(&r,"error",0,json!({"code":"worker_busy"}))).as_bytes()).await?;output.flush().await?;continue;}
                let cancel=Arc::new(AtomicBool::new(false));active=Some((r.clone(),cancel.clone()));
                let sender=tx.clone();let workroot=root.clone();
                tokio::task::spawn_blocking(move||{
                    let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||execute(workroot,r.clone(),cancel,sender.clone(),inline,strings)));
                    let code=match result{Ok(Ok(()))=>return,Ok(Err(e))=>e.code,Err(_)=>"worker_failed"};
                    let _=sender.blocking_send(event(&r,"error",0,json!({"code":code})));
                });
            },
            Some(value)=events.recv()=>{
                if value["kind"]=="complete"||value["kind"]=="error"{active=None;}
                output.write_all(value.to_string().as_bytes()).await?;output.write_all(b"\n").await?;output.flush().await?;
            }
        }
    }
    // Exit the process, rather than waiting indefinitely for a blocking kernel on
    // a closed pipe. The host owns and removes each attempt's scratch directory.
    std::process::exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> Request {
        Request {
            protocol_version: PROTOCOL_VERSION,
            engine_version: ENGINE_VERSION.to_string(),
            request_id: "id".to_string(),
            operation: "split_utf16_source_v1".to_string(),
            attempt: 1,
            source_fingerprint: files::hex_hash(&[]),
            source_identity: files::hex_hash(&[]),
            input: None,
            input_bytes: Some(0),
            strings_bytes: None,
            output_directory: None,
            diagnostics: false,
            inline_rows: false,
        }
    }

    #[test]
    fn transport_has_one_source_and_bounds_each_frame_before_allocation() {
        let mut r = request();
        assert!(r.valid_transport());
        r.input_bytes = Some(MAX_FRAME_BYTES + 1);
        assert!(!r.valid_transport());
        r.input_bytes = Some(MAX_FRAME_BYTES);
        assert!(r.valid_transport());
        r.input = Some(PathBuf::from("input"));
        assert!(!r.valid_transport());
        r.input_bytes = None;
        assert!(r.valid_transport());
        r.input = None;
        assert!(!r.valid_transport());
        r.input_bytes = Some(0);
        r.strings_bytes = Some(0);
        assert!(!r.valid_transport());
        r.operation = "bind_structure_artifacts_v1".to_string();
        assert!(!r.valid_transport());
        r.output_directory = Some(PathBuf::from(".processing-x"));
        assert!(r.valid_transport());
        r.strings_bytes = Some(MAX_FRAME_BYTES + 1);
        assert!(!r.valid_transport());
        assert!(r.directory(Path::new("/")).is_err());
    }

    #[test]
    fn changed_inline_bytes_cannot_reach_the_kernel() {
        let mut r = request();
        r.input_bytes = Some(2);
        r.source_fingerprint = files::hex_hash(b"AB");
        let (tx, mut rx) = mpsc::channel(8);
        let result = execute(
            PathBuf::new(),
            r,
            Arc::new(AtomicBool::new(false)),
            tx,
            Some(b"CD".to_vec()),
            None,
        );
        assert_eq!(result.unwrap_err().code, "source_changed");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn only_an_absent_verification_field_selects_ordinary_assembly() {
        let mut body = json!({"chunks": [], "output":"tmp", "bytes":0, "sha256":""});
        let plain: AssemblyRequest = serde_json::from_value(body.clone()).unwrap();
        assert!(plain.verified_chunk_v1.is_none());
        for invalid in [Value::Null, json!(true), json!(42), json!(""), json!([])] {
            body["verified_chunk_v1"] = invalid;
            assert!(serde_json::from_value::<AssemblyRequest>(body.clone()).is_err());
        }
        body["verified_chunk_v1"] = json!({});
        // An older worker deserializes only the original assembly fields.
        assert!(serde_json::from_value::<files::Assembly>(body.clone()).is_ok());
        let requested: AssemblyRequest = serde_json::from_value(body).unwrap();
        assert!(requested.verified_chunk_v1.is_some());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn verified_single_chunk_checks_the_flushed_inode_without_creating_an_output() {
        use std::fs;
        use std::io::Write;
        use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, OpenOptionsExt};
        use std::time::{SystemTime, UNIX_EPOCH};

        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("ferae-ready-{}-{nonce}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let dir = Temp(dir.canonicalize().unwrap());
        let root = dir.0.join("managed");
        fs::create_dir(&root).unwrap();
        let chunk = root.join("ready.chunk");
        let output = root.join("assembled.part");
        let data = (0..65_543).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        let mut ready = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&chunk)
            .unwrap();
        ready.write_all(&data).unwrap();
        ready.sync_all().unwrap();
        drop(ready);
        let held = fs::File::open(&chunk).unwrap();
        let identity = || {
            let m = held.metadata().unwrap();
            json!({
                "dev":m.dev().to_string(), "ino":m.ino().to_string(),
                "mtime_ns":m.modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos().to_string(),
                "ctime_ns":format!("{}{:09}", m.ctime(), m.ctime_nsec()),
            })
        };
        let hash = files::hex_hash(&data);
        let part = json!({"path":chunk, "bytes":data.len(), "sha256":hash});
        let plain = json!({"chunks":[part], "output":output, "bytes":data.len(), "sha256":hash});
        let mut body = plain.clone();
        body["verified_chunk_v1"] = identity();
        let run = |body: &Value| -> Result<Value> {
            let input = serde_json::to_vec(body).unwrap();
            let mut r = request();
            r.operation = "assemble".to_string();
            r.source_fingerprint = files::hex_hash(&input);
            r.input_bytes = Some(input.len());
            let (tx, mut rx) = mpsc::channel(4);
            execute(
                root.clone(),
                r,
                Arc::new(AtomicBool::new(false)),
                tx,
                Some(input),
                None,
            )?;
            assert_eq!(rx.try_recv().unwrap()["kind"], "progress");
            let row = rx.try_recv().unwrap();
            assert_eq!(row["kind"], "batch");
            let terminal = rx.try_recv().unwrap();
            assert_eq!(terminal["kind"], "complete");
            assert_eq!(
                terminal["payload"]["result_sha256"],
                files::hex_hash(format!("{}\n", row["payload"]).as_bytes())
            );
            Ok(row["payload"].clone())
        };

        let mut expected = json!({"bytes":data.len(), "sha256":hash, "leading":&data[..512]});
        assert_eq!(run(&plain).unwrap(), expected);
        assert_eq!(run(&body).unwrap_err().code, "output_unavailable");
        assert_eq!(fs::read(&output).unwrap(), data);
        fs::remove_file(&output).unwrap();
        expected["verified_chunk_v1"] = identity();
        let cancelled = files::verify_chunk(
            &root,
            &serde_json::from_value(plain.clone()).unwrap(),
            &identity(),
            &AtomicBool::new(true),
        );
        assert!(matches!(cancelled, Err(e) if e.code == "request_cancelled"));
        assert_eq!(run(&body).unwrap(), expected);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        assert_eq!(
            fs::metadata(&chunk).unwrap().ino(),
            held.metadata().unwrap().ino()
        );

        let reject = |pointer: &str, value: Value, code: &str| {
            let mut changed = body.clone();
            *changed.pointer_mut(pointer).unwrap() = value;
            assert_eq!(run(&changed).unwrap_err().code, code);
            assert!(!output.exists());
        };
        for field in ["dev", "ino", "mtime_ns", "ctime_ns"] {
            let pointer = format!("/verified_chunk_v1/{field}");
            let n: i128 = body
                .pointer(&pointer)
                .unwrap()
                .as_str()
                .unwrap()
                .parse()
                .unwrap();
            reject(&pointer, json!((n + 1).to_string()), "chunk_integrity");
        }
        reject("/verified_chunk_v1", json!({}), "chunk_integrity");
        reject(
            "/verified_chunk_v1/ino",
            json!(held.metadata().unwrap().ino()),
            "chunk_integrity",
        );
        reject("/chunks", json!([part, part]), "assembly_limit");
        reject("/chunks/0/bytes", json!(0), "size_mismatch");
        reject("/chunks/0/sha256", json!("0".repeat(64)), "chunk_integrity");
        reject("/sha256", json!("0".repeat(64)), "source_integrity");
        reject("/output", json!(dir.0.join("outside")), "output_scope");
        let outside = dir.0.join("other");
        fs::write(&outside, &data).unwrap();
        reject("/chunks/0/path", json!(outside), "input_scope");
        reject("/chunks/0/path", json!(root), "input_scope");
        let alias = root.join("alias");
        symlink(&chunk, &alias).unwrap();
        reject("/chunks/0/path", json!(alias), "chunk_integrity");
        fs::remove_file(&alias).unwrap();
        fs::hard_link(&chunk, &alias).unwrap();
        let mut linked = body.clone();
        linked["verified_chunk_v1"] = identity();
        assert_eq!(run(&linked).unwrap_err().code, "chunk_integrity");
        fs::remove_file(&alias).unwrap();
        fs::rename(&chunk, &alias).unwrap();
        fs::write(&chunk, &data).unwrap();
        assert_eq!(run(&body).unwrap_err().code, "chunk_integrity");
        assert_eq!(fs::read(&chunk).unwrap(), data);
        assert!(!output.exists());
    }

    #[tokio::test]
    async fn short_frame_fails_and_embedded_newline_does_not_consume_the_next_command() {
        let mut stream = &b"A\nB\0cancel\n"[..];
        let bytes = read_frame(&mut stream, Some(4)).await.unwrap().unwrap();
        assert_eq!(bytes, b"A\nB\0");
        assert_eq!(stream, b"cancel\n");
        assert!(read_frame(&mut stream, Some(8)).await.is_err());
    }
}
