//! Row types and domain enums. Enum string values mirror the CHECK constraints
//! in migrations/0001_init.sql exactly; changing one means a new migration.

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/// Money in minor units (cents). Never f64.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Money {
    pub minor: i64,
    pub currency: [u8; 3],
}

impl Money {
    pub fn currency_str(&self) -> &str {
        std::str::from_utf8(&self.currency).unwrap_or("???")
    }
}

// ---------------------------------------------------------------------------
// Pillar I: Truth Lens
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum DomainSource {
    SeedPre2023,
    Forum,
    User,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct TrustedDomain {
    pub id: i64,
    pub domain: String,
    pub source: DomainSource,
    pub trust_weight: f64,
    pub first_seen_year: Option<i64>,
    pub blocked: bool,
    pub note: Option<String>,
    pub added_at: DateTime<Utc>,
    /// Filled by list queries via a subquery; 0 when the column is absent.
    #[sqlx(default)]
    pub page_count: i64,
}

/// Result of `index_page`: lets callers tell the user what actually happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexOutcome {
    Inserted,
    Updated,
    Unchanged,
}

/// One ranked hit returned to the extension / UI. `snippet` marks matched
/// terms with U+0002 (start) and U+0003 (end); renderers split on those
/// instead of parsing HTML, because page text is untrusted.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SearchHit {
    pub id: i64,
    pub url: String,
    pub title: String,
    pub domain: String,
    pub snippet: String,
    pub score: f64,
}

// ---------------------------------------------------------------------------
// Pillar II: SubKill
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum BillingCycle {
    Weekly,
    Monthly,
    Quarterly,
    Yearly,
    Unknown,
}

impl BillingCycle {
    /// Billing events in the 12 months after cancelling (the ledger's horizon).
    pub fn cycles_per_year(self) -> i64 {
        match self {
            Self::Weekly => 52,
            Self::Monthly => 12,
            Self::Quarterly => 4,
            Self::Yearly => 1,
            Self::Unknown => 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionStatus {
    Active,
    CancelPending,
    Cancelled,
    Error,
}

/// A subscription row. Holds a *reference* to the keychain entry
/// (`keychain_service` + `id` as account), never the secret itself.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Subscription {
    pub id: String, // UUIDv4
    pub service_name: String,
    pub login_url: String,
    pub billing_url: Option<String>,
    pub keychain_service: String,
    pub username_hint: Option<String>,
    pub amount_minor: Option<i64>,
    pub currency: String,
    pub billing_cycle: BillingCycle,
    pub next_renewal: Option<NaiveDate>,
    pub script_id: String,
    pub status: SubscriptionStatus,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Input from the "add subscription" form. The password goes straight to the
/// keychain and is dropped (zeroized); it never touches SQLite or logs.
#[derive(Debug, Deserialize)]
pub struct NewSubscription {
    pub service_name: String,
    pub login_url: String,
    pub billing_url: Option<String>,
    pub username: String,
    pub password: secrecy::SecretString,
    pub amount_minor: Option<i64>,
    pub currency: Option<String>,
    pub billing_cycle: Option<BillingCycle>,
    pub next_renewal: Option<NaiveDate>,
    pub script_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Running,
    /// Flow hit something it can't solve alone (CAPTCHA, 2FA, retention call).
    NeedsUser,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct CancellationJob {
    pub id: i64,
    pub subscription_id: String,
    pub status: JobStatus,
    pub attempt: i64,
    pub current_step: Option<String>,
    pub last_error: Option<String>,
    pub evidence_path: Option<String>,
    pub queued_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub dry_run: bool,
    pub headed: bool,
    /// User-facing reason for needs_user / failed.
    pub detail: Option<String>,
}

/// Subscription plus its most recent job, for the SubKill table.
#[derive(Debug, Clone, Serialize)]
pub struct SubscriptionView {
    #[serde(flatten)]
    pub sub: Subscription,
    pub last_job: Option<CancellationJob>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct LedgerEntry {
    pub id: i64,
    pub subscription_id: Option<String>,
    pub job_id: Option<i64>,
    pub service_name: String,
    pub amount_minor: i64,
    pub currency: String,
    pub cycles_per_year: i64,
    pub saved_minor: i64,
    pub created_at: DateTime<Utc>,
}

/// Totals per currency (amounts are never converted).
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SavingsTotal {
    pub currency: String,
    pub saved_minor: i64,
    pub cancellations: i64,
}

// ---------------------------------------------------------------------------
// Pillar V: Life Vault
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum DocType {
    MedicalBill,
    UtilityBill,
    Invoice,
    Receipt,
    BankStatement,
    TaxForm,
    Insurance,
    IdDocument,
    Contract,
    Letter,
    Unknown,
}

impl DocType {
    /// Segment used in the generated filename, e.g. `2026-04-15_Medical_Bill_USD150.00.pdf`.
    pub fn file_label(self) -> &'static str {
        match self {
            Self::MedicalBill => "Medical_Bill",
            Self::UtilityBill => "Utility_Bill",
            Self::Invoice => "Invoice",
            Self::Receipt => "Receipt",
            Self::BankStatement => "Bank_Statement",
            Self::TaxForm => "Tax_Form",
            Self::Insurance => "Insurance",
            Self::IdDocument => "ID",
            Self::Contract => "Contract",
            Self::Letter => "Letter",
            Self::Unknown => "Document",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum DocStatus {
    Pending,
    Processing,
    Filed,
    /// Parsed, but confidence too low to auto-rename. Surfaced in the UI.
    NeedsReview,
    Failed,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct VaultDocument {
    pub id: i64,
    pub sha256: String,
    pub original_name: String,
    pub stored_path: String,
    pub mime: String,
    pub doc_type: DocType,
    pub doc_date: Option<NaiveDate>,
    pub amount_minor: Option<i64>,
    pub currency: Option<String>,
    #[serde(skip_serializing)] // fetched on demand; keeps list payloads small
    pub ocr_text: String,
    pub ocr_confidence: Option<f64>,
    pub status: DocStatus,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub processed_at: Option<DateTime<Utc>>,
}

/// Output of the OCR + regex pipeline, before it is written to the DB.
#[derive(Debug, Clone, Serialize)]
pub struct ExtractedFields {
    pub doc_type: DocType,
    pub doc_date: Option<NaiveDate>,
    pub amount: Option<Money>,
    pub ocr_confidence: Option<f64>,
}
