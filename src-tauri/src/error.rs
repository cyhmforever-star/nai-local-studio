use crate::domain::CostEstimate;
use serde::Serialize;
use thiserror::Error;

pub type StudioResult<T> = Result<T, StudioError>;

/// IPC errors deliberately exclude remote response bodies, headers and OS error text.
#[derive(Clone, Debug, Error, PartialEq, Eq, Serialize)]
#[serde(tag = "code", content = "data")]
pub enum StudioError {
    #[error("A persistent API token is required")]
    MissingToken,
    #[error("Invalid persistent API token format")]
    InvalidToken,
    #[error("OS credential vault unavailable")]
    VaultUnavailable,
    #[error("The active credential changed during this request")]
    AccountChanged,
    #[error("Another copy of NAI Local Studio owns this database")]
    DatabaseInUse,
    #[error("Cannot access the studio database")]
    Database,
    #[error("Select a valid local archive directory")]
    InvalidArchiveDirectory,
    #[error("NovelAI rejected the API token")]
    Unauthorized,
    #[error("Cannot reach NovelAI")]
    Network,
    #[error("NovelAI returned HTTP {0}")]
    HttpStatus(u16),
    #[error("Unrecognized subscription data")]
    InvalidSubscription,
    #[error("Anlas confirmation required")]
    GuardrailConfirmationRequired(CostEstimate),
    #[error("Invalid parameters: {0}")]
    Validation(String),
    #[error("Protocol error: {0}")]
    Protocol(String),
    #[error("No NovelAI metadata found: {0}")]
    NoMetadata(String),
    #[error("Resource not found: {0}")]
    NotFound(String),
    #[error("File I/O error: {0}")]
    Io(String),
    #[error("NovelAI rate limited the request")]
    RateLimited,
    #[error("Insufficient Anlas balance")]
    InsufficientAnlas,
    #[error("Request may have been billed before failure: {0}")]
    MaybeProcessed(String),
    #[error("Operation not implemented: {0}")]
    NotImplemented(&'static str),
    #[error("No gateway fixture configured for {0}")]
    MissingFixture(&'static str),
}

impl From<std::io::Error> for StudioError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.kind().to_string())
    }
}

impl From<rusqlite::Error> for StudioError {
    fn from(_: rusqlite::Error) -> Self {
        Self::Database
    }
}

impl From<keyring::Error> for StudioError {
    fn from(_: keyring::Error) -> Self {
        Self::VaultUnavailable
    }
}
