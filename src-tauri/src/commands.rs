use crate::{
    domain::{AccountState, BootstrapState, StudioSettings, TokenStatus},
    error::StudioResult,
    studio::StudioCore,
};
use tauri::{AppHandle, Emitter, State};

// Run even the synchronous vault operations off the window thread.
#[tauri::command]
pub async fn get_bootstrap_state(core: State<'_, StudioCore>) -> StudioResult<BootstrapState> {
    core.get_bootstrap_state()
}

#[tauri::command]
pub async fn save_api_token(
    app: AppHandle,
    core: State<'_, StudioCore>,
    token: String,
) -> StudioResult<TokenStatus> {
    let status = core.save_api_token(&token)?;
    let _ = app.emit("AccountUpdated", None::<AccountState>);
    Ok(status)
}

#[tauri::command]
pub async fn clear_api_token(
    app: AppHandle,
    core: State<'_, StudioCore>,
) -> StudioResult<TokenStatus> {
    let status = core.clear_api_token()?;
    let _ = app.emit("AccountUpdated", None::<AccountState>);
    Ok(status)
}

#[tauri::command]
pub async fn refresh_account_state(
    app: AppHandle,
    core: State<'_, StudioCore>,
) -> StudioResult<AccountState> {
    let result = core.refresh_account_state().await;
    let _ = app.emit("AccountUpdated", core.account_state());
    result
}

#[tauri::command]
pub async fn update_settings(
    core: State<'_, StudioCore>,
    settings: StudioSettings,
) -> StudioResult<StudioSettings> {
    core.update_settings(settings)
}
