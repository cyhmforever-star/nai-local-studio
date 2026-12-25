use crate::{
    db::StudioDb,
    domain::{AccountState, BootstrapState, StudioSettings, TokenStatus},
    error::{StudioError, StudioResult},
    gateway::NovelAiGateway,
    vault::{redact_token, validate_token, CredentialVault},
};
use parking_lot::{Mutex, RwLock};
use std::{path::Path, sync::Arc};

#[derive(Default)]
struct Session {
    revision: u64,
    account: Option<AccountState>,
}

pub struct StudioCore {
    pub(crate) db: StudioDb,
    pub(crate) gateway: Arc<dyn NovelAiGateway>,
    vault: Arc<dyn CredentialVault>,
    session: Mutex<Session>,
    settings: RwLock<StudioSettings>,
}

impl StudioCore {
    pub fn new(
        db: StudioDb,
        vault: Arc<dyn CredentialVault>,
        gateway: Arc<dyn NovelAiGateway>,
    ) -> StudioResult<Self> {
        let settings = RwLock::new(db.load_settings()?);
        Ok(Self {
            db,
            gateway,
            vault,
            session: Mutex::default(),
            settings,
        })
    }

    pub fn get_bootstrap_state(&self) -> StudioResult<BootstrapState> {
        let mut session = self.session.lock();
        let token = self.vault.get_token()?;
        if token.is_none() {
            // The entry may also have been removed from the OS vault directly.
            session.revision += 1;
            session.account = None;
        }
        Ok(BootstrapState {
            settings: self.settings(),
            token: redact_token(token.as_deref()),
            account: session.account.clone(),
        })
    }

    pub fn save_api_token(&self, token: &str) -> StudioResult<TokenStatus> {
        let token = token.trim();
        validate_token(token)?;
        let mut session = self.session.lock();
        self.vault.save_token(token)?;
        session.revision += 1;
        session.account = None;
        Ok(redact_token(Some(token)))
    }

    pub fn clear_api_token(&self) -> StudioResult<TokenStatus> {
        let mut session = self.session.lock();
        self.vault.clear_token()?;
        session.revision += 1;
        session.account = None;
        Ok(redact_token(None))
    }

    /// Rust-only access for gateway operations. Never register this as an IPC command.
    pub(crate) fn require_token(&self) -> StudioResult<String> {
        let token = self.vault.get_token()?.ok_or(StudioError::MissingToken)?;
        validate_token(&token)?;
        Ok(token)
    }

    pub async fn refresh_account_state(&self) -> StudioResult<AccountState> {
        // Do not hold the vault/session lock across network I/O. A token change
        // or a newer refresh invalidates this request even if it finishes last.
        let (revision, token) = {
            let mut session = self.session.lock();
            session.revision += 1;
            session.account = None;
            (session.revision, self.require_token()?)
        };
        let result = self.gateway.fetch_account_state(&token).await;
        let mut session = self.session.lock();
        if session.revision != revision {
            return Err(StudioError::AccountChanged);
        }
        let account = result?;
        session.account = Some(account.clone());
        Ok(account)
    }

    pub fn account_state(&self) -> Option<AccountState> {
        self.session.lock().account.clone()
    }

    pub fn settings(&self) -> StudioSettings {
        self.settings.read().clone()
    }

    pub fn update_settings(&self, settings: StudioSettings) -> StudioResult<StudioSettings> {
        let mut current = self.settings.write();
        // A disconnected external archive must not prevent enabling the guardrail.
        if current.archive_dir != settings.archive_dir && !settings.archive_dir.is_empty() {
            let path = Path::new(&settings.archive_dir);
            if !path.is_absolute() || !path.is_dir() {
                return Err(StudioError::InvalidArchiveDirectory);
            }
        }
        self.db.save_settings(&settings)?;
        *current = settings.clone();
        Ok(settings)
    }
}
