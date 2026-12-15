//! SubKill credential vault backed by the OS keychain (macOS Keychain,
//! Windows Credential Manager, Linux Secret Service). SQLite never sees secrets.

use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::{AppError, AppResult};

pub const KEYCHAIN_SERVICE: &str = "app.sovereign.subkill";

/// Decrypted login, held only for as long as it takes to hand it to the
/// sidecar over stdin. `SecretString` redacts Debug and zeroizes on drop.
pub struct Credential {
    pub username: String,
    pub password: SecretString,
}

/// Wire format stored as the keychain "password". Plain Strings so serde
/// works, wiped from memory as soon as it goes out of scope.
#[derive(Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
struct KeychainBlob {
    username: String,
    password: String,
}

#[derive(Clone)]
pub struct CredentialStore {
    service: String,
}

impl Default for CredentialStore {
    fn default() -> Self {
        Self { service: KEYCHAIN_SERVICE.to_owned() }
    }
}

impl CredentialStore {
    fn entry(&self, subscription_id: &str) -> AppResult<keyring::Entry> {
        Ok(keyring::Entry::new(&self.service, subscription_id)?)
    }

    pub fn put(&self, subscription_id: &str, cred: &Credential) -> AppResult<()> {
        let blob = KeychainBlob {
            username: cred.username.clone(),
            password: cred.password.expose_secret().to_owned(),
        };
        let mut json = serde_json::to_string(&blob)?;
        let res = self.entry(subscription_id)?.set_password(&json);
        json.zeroize();
        Ok(res?)
    }

    pub fn get(&self, subscription_id: &str) -> AppResult<Credential> {
        let mut json = match self.entry(subscription_id)?.get_password() {
            Ok(s) => s,
            Err(keyring::Error::NoEntry) => {
                return Err(AppError::NotFound(format!("credential for {subscription_id}")))
            }
            Err(e) => return Err(e.into()),
        };
        let parsed: Result<KeychainBlob, _> = serde_json::from_str(&json);
        json.zeroize();
        let blob = parsed?;
        Ok(Credential {
            username: blob.username.clone(),
            password: SecretString::from(blob.password.clone()),
        })
    }

    /// Idempotent: deleting a missing entry is not an error.
    pub fn delete(&self, subscription_id: &str) -> AppResult<()> {
        match self.entry(subscription_id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}
