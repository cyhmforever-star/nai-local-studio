//! Only these commands are exposed to the WebView. The endpoint, key, target,
//! installer and restart authority all stay native.
use crate::StudioCore;
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tauri::{
    ipc::Channel,
    utils::{config::BundleType, platform},
    AppHandle, State,
};
use tauri_plugin_updater::{Error as PluginError, Update, UpdaterExt};
use tokio::sync::{Mutex, OwnedMutexGuard};

#[cfg(test)]
mod tests;

const RELEASES: &str = "https://github.com/cyhmforever-star/nai-local-studio/releases/download";
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UpdateError {
    Unavailable,
    Invalid,
    Busy,
    QueueActive,
    Stale,
    InstallFailed,
}

impl From<PluginError> for UpdateError {
    fn from(error: PluginError) -> Self {
        match error {
            PluginError::Reqwest(e) if e.is_decode() => Self::Invalid,
            PluginError::Reqwest(_)
            | PluginError::Network(_)
            | PluginError::ReleaseNotFound
            | PluginError::UnsupportedOs
            | PluginError::UnsupportedArch => Self::Unavailable,
            PluginError::Minisign(_)
            | PluginError::Base64(_)
            | PluginError::SignatureUtf8(_)
            | PluginError::SignedVersionMismatch { .. }
            | PluginError::MissingSignedVersion
            | PluginError::InvalidUpdaterFormat
            | PluginError::Serialization(_)
            | PluginError::Semver(_)
            | PluginError::UrlParse(_)
            | PluginError::TargetNotFound(_)
            | PluginError::TargetsNotFound(_)
            | PluginError::InsecureTransportProtocol => Self::Invalid,
            _ => Self::InstallFailed,
        }
    }
}

#[derive(Serialize)]
pub(crate) struct UpdateInfo {
    version: String,
    notes: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Stage {
    Downloading,
    Installing,
    Restarting,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    stage: Stage,
    downloaded: u64,
    total: Option<u64>,
}

#[derive(Default)]
pub(crate) struct Updates(Arc<Mutex<Session>>);

#[derive(Default)]
enum Session {
    #[default]
    Idle,
    Offered {
        version: String,
        signature: String,
    },
    Restarting,
}

impl Updates {
    // Never queue a second user action behind a download. The owned async guard
    // follows the blocking install even if its IPC future is dropped.
    fn begin(&self) -> Result<OwnedMutexGuard<Session>, UpdateError> {
        let session = self
            .0
            .clone()
            .try_lock_owned()
            .map_err(|_| UpdateError::Busy)?;
        if matches!(*session, Session::Restarting) {
            return Err(UpdateError::Busy);
        }
        Ok(session)
    }
}

impl Session {
    fn signature_for(&self, selected: &str) -> Result<&str, UpdateError> {
        match self {
            Self::Offered { version, signature } if version == selected => Ok(signature),
            _ => Err(UpdateError::Stale),
        }
    }
}

struct Package {
    target: &'static str,
    filename: &'static str,
}

impl Package {
    fn for_bundle(target: Option<&str>, bundle: Option<BundleType>) -> Result<Self, UpdateError> {
        match (target, bundle) {
            (Some("darwin-aarch64"), _) => Ok(Self {
                target: "darwin-aarch64",
                filename: "nai-local-studio-macos-arm64.app.tar.gz",
            }),
            (Some("windows-x86_64"), Some(BundleType::Msi)) => Ok(Self {
                target: "windows-x86_64-msi",
                filename: "nai-local-studio-windows-x64.msi",
            }),
            (Some("windows-x86_64"), _) => Ok(Self {
                target: "windows-x86_64",
                filename: "nai-local-studio-windows-x64-setup.exe",
            }),
            _ => Err(UpdateError::Unavailable),
        }
    }

    fn validate(&self, version: &str, url: &str, signature: &str) -> Result<(), UpdateError> {
        let expected = format!("{RELEASES}/v{version}/{}", self.filename);
        if signature.trim().is_empty() || url != expected {
            return Err(UpdateError::Invalid);
        }
        Ok(())
    }
}

async fn latest(app: &AppHandle) -> Result<Option<Update>, UpdateError> {
    let package = Package::for_bundle(
        tauri_plugin_updater::target().as_deref(),
        platform::bundle_type(),
    )?;
    let updater = app
        .updater_builder()
        // Windows runs this before ShellExecuteW can fail. Don't hide windows
        // or drain IPC resources; the plugin exits on successful launch.
        .on_before_exit(|| {})
        .target(package.target)
        .version_comparator(|current, release| {
            release.version.pre.is_empty()
                && release.version.build.is_empty()
                && release.version > current
        })
        .timeout(CHECK_TIMEOUT)
        // GitHub redirects both the manifest and binaries to its asset CDN.
        .configure_client(|client| client.https_only(true).connect_timeout(CHECK_TIMEOUT))
        .build()?;
    let Some(mut update) = updater.check().await? else {
        return Ok(None);
    };
    package.validate(
        &update.version,
        update.download_url.as_str(),
        &update.signature,
    )?;
    // The plugin does not propagate the check timeout to the download.
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    Ok(Some(update))
}

#[tauri::command]
pub(crate) async fn check_for_update(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<Option<UpdateInfo>, UpdateError> {
    let mut session = updates.begin()?;
    *session = Session::Idle;
    let Some(update) = latest(&app).await? else {
        return Ok(None);
    };
    *session = Session::Offered {
        version: update.version.clone(),
        signature: update.signature,
    };
    Ok(Some(UpdateInfo {
        version: update.version,
        notes: update.body.unwrap_or_default(),
    }))
}

#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    updates: State<'_, Updates>,
    core: State<'_, StudioCore>,
    version: String,
    on_progress: Channel<Progress>,
) -> Result<(), UpdateError> {
    let mut session = updates.begin()?;
    let signature = session.signature_for(&version)?;
    if !core
        .can_install_update()
        .map_err(|_| UpdateError::Unavailable)?
    {
        return Err(UpdateError::QueueActive);
    }
    // Outside a macOS bundle the plugin would replace the executable's parent
    // directory (e.g. target/debug), not an application.
    #[cfg(target_os = "macos")]
    {
        let exe = platform::current_exe().map_err(|_| UpdateError::Unavailable)?;
        let bundle = tauri_plugin_updater::extract_path_from_executable(&exe)?;
        if bundle.extension().is_none_or(|ext| ext != "app")
            || !exe
                .parent()
                .is_some_and(|dir| dir.ends_with("Contents/MacOS"))
        {
            return Err(UpdateError::Unavailable);
        }
    }
    // Revalidate the offer. A moved latest tag or a re-published package
    // requires a new check and explicit selection, never an implicit upgrade.
    let update = latest(&app)
        .await?
        .filter(|update| update.version == version && update.signature == signature)
        .ok_or(UpdateError::Stale)?;
    let mut transfer = Transfer::new(on_progress);
    let bytes = update
        .download(
            |size, total| transfer.chunk(size, total),
            // This hook precedes signature and signed-version verification.
            || {},
        )
        .await?;
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        transfer.install_verified(
            &core,
            &mut session,
            || update.install(bytes),
            || app.request_restart(),
        )
    })
    .await
    .map_err(|_| UpdateError::InstallFailed)?
}

struct Transfer {
    channel: Channel<Progress>,
    downloaded: u64,
    total: Option<u64>,
    last_sent: u64,
}

impl Transfer {
    fn new(channel: Channel<Progress>) -> Self {
        let transfer = Self {
            channel,
            downloaded: 0,
            total: None,
            last_sent: 0,
        };
        transfer.send(Stage::Downloading);
        transfer
    }

    fn send(&self, stage: Stage) {
        let _ = self.channel.send(Progress {
            stage,
            downloaded: self.downloaded,
            total: self.total,
        });
    }

    fn chunk(&mut self, size: usize, total: Option<u64>) {
        self.downloaded += size as u64;
        self.total = total;
        if self.last_sent == 0
            || self.downloaded - self.last_sent >= 128 * 1024
            || Some(self.downloaded) == total
        {
            self.last_sent = self.downloaded;
            self.send(Stage::Downloading);
        }
    }

    fn install_verified(
        self,
        core: &StudioCore,
        session: &mut Session,
        install: impl FnOnce() -> tauri_plugin_updater::Result<()>,
        restart: impl FnOnce(),
    ) -> Result<(), UpdateError> {
        let reservation = core
            .reserve_update_install()
            .map_err(|_| UpdateError::Unavailable)?
            .ok_or(UpdateError::QueueActive)?;
        self.send(Stage::Installing);
        install()?;
        // Tauri can start the new process before the old one exits, and a
        // failed exit request restarts directly without a RunEvent::Exit.
        reservation
            .handoff_for_restart()
            .map_err(|_| UpdateError::InstallFailed)?;
        *session = Session::Restarting;
        // Windows exits inside install() and the installer relaunches the app.
        if !cfg!(windows) {
            self.send(Stage::Restarting);
            restart();
        }
        Ok(())
    }
}
