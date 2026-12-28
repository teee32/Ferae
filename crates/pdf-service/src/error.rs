use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

#[derive(Debug, Clone)]
pub struct Error {
    pub status: u16,
    pub code: &'static str,
    pub message: &'static str,
}
pub type Result<T> = std::result::Result<T, Error>;
impl Error {
    pub const fn new(status: u16, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
        }
    }
    pub fn cancelled() -> Self {
        Self::new(499, "request_cancelled", "PDF request was cancelled.")
    }
    pub fn stopping() -> Self {
        Self::new(503, "service_stopping", "PDF service is stopping.")
    }
}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        if matches!(error.kind(), std::io::ErrorKind::StorageFull) {
            Self::new(
                507,
                "pdf_disk_full",
                "Insufficient working space for this PDF.",
            )
        } else {
            Self::new(
                500,
                "pdf_service_failed",
                "PDF processing is unavailable; the application preserves the original.",
            )
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.code)
    }
}
impl std::error::Error for Error {}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut response = (
            StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(json!({ "error": { "code": self.code, "message": self.message } })),
        )
            .into_response();
        if self.status == 503 {
            response
                .headers_mut()
                .insert("retry-after", "2".parse().unwrap());
        }
        response
    }
}
