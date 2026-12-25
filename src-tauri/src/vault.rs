use crate::{
    domain::TokenStatus,
    error::{StudioError, StudioResult},
};
use parking_lot::Mutex;

pub const SERVICE: &str = "com.cyhm.nai-desktop-studio";
const ACCOUNT: &str = "novelai-persistent-token";

/// Kept behind StudioCore. There is intentionally no IPC command for reading a secret.
pub trait CredentialVault: Send + Sync {
    fn get_token(&self) -> StudioResult<Option<String>>;
    fn save_token(&self, token: &str) -> StudioResult<()>;
    fn clear_token(&self) -> StudioResult<()>;
}

pub fn validate_token(token: &str) -> StudioResult<()> {
    if !token
        .strip_prefix("pst-")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_graphic()))
    {
        return Err(StudioError::InvalidToken);
    }
    Ok(())
}

pub fn redact_token(token: Option<&str>) -> TokenStatus {
    TokenStatus {
        has_token: token.is_some(),
        masked_token: token.map(|_| "pst-••••".to_owned()),
    }
}

pub struct OsKeyringVault;

impl OsKeyringVault {
    fn entry(&self) -> StudioResult<keyring::Entry> {
        Ok(keyring::Entry::new(SERVICE, ACCOUNT)?)
    }
}

impl CredentialVault for OsKeyringVault {
    fn get_token(&self) -> StudioResult<Option<String>> {
        match self.entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn save_token(&self, token: &str) -> StudioResult<()> {
        validate_token(token)?;
        Ok(self.entry()?.set_password(token)?)
    }

    fn clear_token(&self) -> StudioResult<()> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

/// Explicit test injection only. A locked OS vault never falls back to this store.
#[derive(Default)]
pub struct MemoryCredentialVault {
    token: Mutex<Option<String>>,
}

impl CredentialVault for MemoryCredentialVault {
    fn get_token(&self) -> StudioResult<Option<String>> {
        Ok(self.token.lock().clone())
    }

    fn save_token(&self, token: &str) -> StudioResult<()> {
        validate_token(token)?;
        *self.token.lock() = Some(token.to_owned());
        Ok(())
    }

    fn clear_token(&self) -> StudioResult<()> {
        *self.token.lock() = None;
        Ok(())
    }
}
