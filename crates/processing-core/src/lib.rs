//! Deterministic processing kernels. Database identity and publication stay in the API.
pub mod artifacts;
pub mod epub;
pub mod files;
pub mod pdf;
pub mod structure;
pub mod text;
pub const PROTOCOL_VERSION: u32 = 1;
pub const ENGINE_VERSION: &str = "vibe-processing-1";
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

#[derive(Debug, thiserror::Error)]
#[error("{code}")]
pub struct Error {
    pub code: &'static str,
}
pub type Result<T> = std::result::Result<T, Error>;
pub fn error(code: &'static str) -> Error {
    Error { code }
}
