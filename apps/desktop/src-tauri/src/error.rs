use serde::{ser::SerializeStruct, Serialize, Serializer};

/// Single error type for every Tauri command. Serialized to the frontend as
/// `{ kind, message }` so the UI can branch on `kind` without string matching.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
    #[error("migration error: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("keychain error: {0}")]
    Keychain(#[from] keyring::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("tauri error: {0}")]
    Tauri(#[from] tauri::Error),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid input: {0}")]
    Invalid(String),
    #[error("ocr failed: {0}")]
    Ocr(String),
    #[error("sidecar failed: {0}")]
    Sidecar(String),
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            Self::Db(_) | Self::Migrate(_) => "db",
            Self::Io(_) => "io",
            Self::Keychain(_) => "keychain",
            Self::Json(_) => "json",
            Self::Tauri(_) => "tauri",
            Self::NotFound(_) => "not_found",
            Self::Invalid(_) => "invalid",
            Self::Ocr(_) => "ocr",
            Self::Sidecar(_) => "sidecar",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut st = s.serialize_struct("AppError", 2)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}

pub type AppResult<T> = std::result::Result<T, AppError>;
