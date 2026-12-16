//! Offline license keys (PRD A.1): `SOV1-<base64url(JSON)>.<base64url(Ed25519 sig)>`,
//! issued by `tools/license/issue.mjs`. Only the public key ships in the app,
//! so there is no license server and nothing to phone home to.
//!
//! Tiers (one-time prices): Starter $20, Plus $40, Pro $50. Policy lives in one
//! place, `Feature::min_tier` + `allows`:
//!   * evaluation (14 days): everything
//!   * Starter: library sync folder, Truth Lens bulk import
//!   * Plus:    + Life Vault auto-filing
//!   * Pro:     + live SubKill cancellations (everything)
//!   * unlicensed after the evaluation: search, notes, Focus Shield, SubKill dry runs,
//!     browsing already-filed vault documents.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, NaiveDate, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::sync::{get_setting, set_setting};

/// Public half of the key made by `tools/license/keygen.mjs`.
const PUBLIC_KEY_HEX: &str = "2ef9e640c7f3c04e6c47856a944a3f7f0ace2e3645e3e686135974809f7ef253";
const PRODUCT: &str = "sovereign-v1";
pub const EVAL_DAYS: i64 = 14;
pub const SETTING_LICENSE: &str = "license.key"; // synced: a license follows the user to their other computers
pub const SETTING_EVAL_START: &str = "license.eval_started"; // device-local

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    Starter,
    Plus,
    /// Keys issued before tiers existed carry no tier and were sold as the full bundle.
    #[default]
    Pro,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct License {
    #[serde(default)]
    pub tier: Tier,
    pub v: u32,
    pub product: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub order: Option<String>,
    pub issued: NaiveDate,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum LicenseStatus {
    Licensed { license: License },
    Evaluation { days_left: i64 },
    Expired,
}

/// Things the policy can gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Feature {
    LibrarySync,
    TruthImport,
    VaultAutoFile,
    SubKillLiveCancel,
}

impl Feature {
    pub fn min_tier(self) -> Tier {
        match self {
            Self::LibrarySync | Self::TruthImport => Tier::Starter,
            Self::VaultAutoFile => Tier::Plus,
            Self::SubKillLiveCancel => Tier::Pro,
        }
    }

    /// For error messages.
    pub fn upgrade_hint(self) -> String {
        let (what, tier) = match self {
            Self::LibrarySync => ("syncing your library folder", "Starter ($20)"),
            Self::TruthImport => ("bulk imports", "Starter ($20)"),
            Self::VaultAutoFile => ("Life Vault auto-filing", "Plus ($40)"),
            Self::SubKillLiveCancel => ("live cancellations (dry runs still work)", "Pro ($50)"),
        };
        format!("{what} needs a {tier} license or higher; add one in Settings")
    }
}

/// Pure policy, testable without a database.
pub fn permits(status: &LicenseStatus, feature: Feature) -> bool {
    match status {
        LicenseStatus::Evaluation { .. } => true,
        LicenseStatus::Licensed { license } => license.tier >= feature.min_tier(),
        LicenseStatus::Expired => false,
    }
}

fn public_key() -> AppResult<VerifyingKey> {
    let bytes: [u8; 32] = hex::decode(PUBLIC_KEY_HEX)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| AppError::Invalid("embedded license key is malformed".into()))?;
    VerifyingKey::from_bytes(&bytes).map_err(|_| AppError::Invalid("embedded license key is malformed".into()))
}

pub fn verify_with(key: &VerifyingKey, text: &str) -> AppResult<License> {
    let bad = || AppError::Invalid("that is not a valid Sovereign license key".into());
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let rest = compact.strip_prefix("SOV1-").ok_or_else(bad)?;
    let (body, sig) = rest.split_once('.').ok_or_else(bad)?;
    let sig_bytes: [u8; 64] = URL_SAFE_NO_PAD.decode(sig).ok().and_then(|b| b.try_into().ok()).ok_or_else(bad)?;
    key.verify_strict(body.as_bytes(), &Signature::from_bytes(&sig_bytes)).map_err(|_| bad())?;
    let json = URL_SAFE_NO_PAD.decode(body).map_err(|_| bad())?;
    let lic: License = serde_json::from_slice(&json).map_err(|_| bad())?;
    if lic.v != 1 || lic.product != PRODUCT {
        return Err(AppError::Invalid("this key is for a different product or version".into()));
    }
    Ok(lic)
}

pub fn verify(text: &str) -> AppResult<License> {
    verify_with(&public_key()?, text)
}

pub async fn status(pool: &SqlitePool, now: DateTime<Utc>) -> AppResult<LicenseStatus> {
    if let Some(key) = get_setting::<String>(pool, SETTING_LICENSE).await? {
        if let Ok(license) = verify(&key) {
            return Ok(LicenseStatus::Licensed { license });
        }
    }
    let started = match get_setting::<DateTime<Utc>>(pool, SETTING_EVAL_START).await? {
        Some(t) => t,
        None => {
            set_setting(pool, SETTING_EVAL_START, &now).await?;
            now
        }
    };
    let used = (now - started).num_days().max(0);
    Ok(if used < EVAL_DAYS { LicenseStatus::Evaluation { days_left: EVAL_DAYS - used } } else { LicenseStatus::Expired })
}

pub async fn allows(pool: &SqlitePool, feature: Feature) -> AppResult<bool> {
    Ok(permits(&status(pool, Utc::now()).await?, feature))
}

/// `Err` with an upgrade hint when the feature isn't covered.
pub async fn require(pool: &SqlitePool, feature: Feature) -> AppResult<()> {
    if allows(pool, feature).await? { Ok(()) } else { Err(AppError::Invalid(feature.upgrade_hint())) }
}

pub async fn activate(pool: &SqlitePool, text: &str) -> AppResult<License> {
    let lic = verify(text)?;
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    set_setting(pool, SETTING_LICENSE, &compact).await?;
    Ok(lic)
}

pub async fn remove(pool: &SqlitePool) -> AppResult<()> {
    sqlx::query("DELETE FROM settings WHERE key = ?1").bind(SETTING_LICENSE).execute(pool).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn issue(sk: &SigningKey, payload: &serde_json::Value) -> String {
        let body = URL_SAFE_NO_PAD.encode(payload.to_string());
        let sig = URL_SAFE_NO_PAD.encode(sk.sign(body.as_bytes()).to_bytes());
        format!("SOV1-{body}.{sig}")
    }

    fn payload() -> serde_json::Value {
        serde_json::json!({ "v": 1, "product": "sovereign-v1", "id": "x", "name": "Ada", "order": null, "issued": "2026-12-15" })
    }

    #[test]
    fn valid_key_verifies_and_tampering_fails() -> anyhow::Result<()> {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let vk = sk.verifying_key();
        let key = issue(&sk, &payload());
        assert_eq!(verify_with(&vk, &key)?.name, "Ada");
        // whitespace / line breaks from email clients are tolerated
        let wrapped = format!("  {}\n{}  ", &key[..30], &key[30..]);
        assert!(verify_with(&vk, &wrapped).is_ok());

        // Change the name without re-signing.
        let (head, sig) = key.split_once('.').ok_or_else(|| anyhow::anyhow!("format"))?;
        let mut p = payload();
        p["name"] = "Mallory".into();
        let forged = format!("SOV1-{}.{sig}", URL_SAFE_NO_PAD.encode(p.to_string()));
        assert!(verify_with(&vk, &forged).is_err());
        assert!(verify_with(&vk, head).is_err());

        // Signed by somebody else's key.
        let other = SigningKey::from_bytes(&[9u8; 32]);
        assert!(verify_with(&vk, &issue(&other, &payload())).is_err());

        // Right signature, wrong product.
        let mut p = payload();
        p["product"] = "sovereign-v2".into();
        assert!(verify_with(&vk, &issue(&sk, &p)).is_err());
        Ok(())
    }

    /// Cross-checks tools/license/issue.mjs against this verifier and the embedded key:
    /// SOV_TEST_LICENSE="$(node tools/license/issue.mjs --name Test)" cargo test license_from_issuer -- --ignored
    #[test]
    #[ignore = "needs a key issued with the real private key"]
    fn license_from_issuer() -> anyhow::Result<()> {
        let key = std::env::var("SOV_TEST_LICENSE")?;
        let lic = verify(&key)?;
        assert_eq!(lic.product, "sovereign-v1");
        Ok(())
    }

    #[test]
    fn tiers_unlock_in_order_and_old_keys_are_pro() -> anyhow::Result<()> {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let vk = sk.verifying_key();
        assert_eq!(verify_with(&vk, &issue(&sk, &payload()))?.tier, Tier::Pro, "pre-tier keys stay full");
        let lic = |tier: &str| -> anyhow::Result<LicenseStatus> {
            let mut p = payload();
            p["tier"] = tier.into();
            Ok(LicenseStatus::Licensed { license: verify_with(&vk, &issue(&sk, &p))? })
        };
        let all = [Feature::LibrarySync, Feature::TruthImport, Feature::VaultAutoFile, Feature::SubKillLiveCancel];
        let allowed = |st: &LicenseStatus| all.iter().filter(|f| permits(st, **f)).count();
        assert_eq!(allowed(&lic("starter")?), 2);
        assert_eq!(allowed(&lic("plus")?), 3);
        assert_eq!(allowed(&lic("pro")?), 4);
        assert_eq!(allowed(&LicenseStatus::Evaluation { days_left: 3 }), 4);
        assert_eq!(allowed(&LicenseStatus::Expired), 0);
        let mut p = payload();
        p["tier"] = "platinum".into();
        assert!(verify_with(&vk, &issue(&sk, &p)).is_err(), "unknown tier is rejected");
        Ok(())
    }

    #[test]
    fn embedded_public_key_parses() {
        assert!(public_key().is_ok());
    }

    #[tokio::test]
    async fn evaluation_then_expired() -> anyhow::Result<()> {
        let path = std::env::temp_dir().join(format!("sov-lic-{}.db", uuid::Uuid::new_v4()));
        let pool = crate::db::connect(&path).await?;
        let t0 = Utc::now();
        assert!(matches!(status(&pool, t0).await?, LicenseStatus::Evaluation { days_left: 14 }));
        assert!(matches!(status(&pool, t0 + chrono::Duration::days(13)).await?, LicenseStatus::Evaluation { days_left: 1 }));
        assert!(matches!(status(&pool, t0 + chrono::Duration::days(14)).await?, LicenseStatus::Expired));
        assert!(activate(&pool, "SOV1-garbage.sig").await.is_err());
        pool.close().await;
        let _ = std::fs::remove_file(path);
        Ok(())
    }
}
