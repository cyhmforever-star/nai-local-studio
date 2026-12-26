use super::*;
use crate::{
    db::StudioDb,
    domain::{GenerationRecipe, QueueStatus},
    gateway::FakeNovelAiGateway,
    queue::store,
    vault::MemoryCredentialVault,
    StudioError,
};
use serde_json::{json, Value};
use std::{cell::Cell, sync::mpsc};
use tauri::ipc::InvokeResponseBody;

fn core(db: StudioDb) -> StudioCore {
    StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        Arc::new(FakeNovelAiGateway::default()),
    )
    .unwrap()
}

fn assert_locked(path: &std::path::Path) {
    assert!(matches!(
        StudioDb::open(path),
        Err(StudioError::DatabaseInUse)
    ));
}

fn transfer() -> (Transfer, mpsc::Receiver<Value>) {
    let (tx, rx) = mpsc::channel();
    let channel = Channel::new(move |body| {
        let InvokeResponseBody::Json(s) = body else {
            panic!("expected JSON progress");
        };
        tx.send(serde_json::from_str(&s).unwrap()).unwrap();
        Ok(())
    });
    (Transfer::new(channel), rx)
}

#[test]
fn updater_requires_version_bound_signatures_and_the_public_endpoint() {
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let updater: tauri_plugin_updater::Config =
        serde_json::from_value(config["plugins"]["updater"].clone()).unwrap();
    assert!(updater.require_signed_version);
    assert!(!updater.allow_downgrades);
    assert_eq!(updater.endpoints.len(), 1);
    assert_eq!(
        updater.endpoints[0].as_str(),
        "https://github.com/cyhmforever-star/nai-local-studio/releases/latest/download/latest.json"
    );
}

#[test]
fn exact_release_path_and_installer_must_match_the_native_bundle() {
    const WIN: &str = "windows-x86_64";
    const EXE: &str = "nai-local-studio-windows-x64-setup.exe";
    const MSI: &str = "nai-local-studio-windows-x64.msi";
    const MAC: &str = "nai-local-studio-macos-arm64.app.tar.gz";
    for (system, bundle, target, file) in [
        (
            "darwin-aarch64",
            Some(BundleType::App),
            "darwin-aarch64",
            MAC,
        ),
        (WIN, Some(BundleType::Msi), "windows-x86_64-msi", MSI),
        (WIN, Some(BundleType::Nsis), WIN, EXE),
        (WIN, None, WIN, EXE),
    ] {
        let package = Package::for_bundle(Some(system), bundle).unwrap();
        assert_eq!(package.target, target);
        let url = format!("{RELEASES}/v0.4.0/{file}");
        assert_eq!(package.validate("0.4.0", &url, "sig"), Ok(()));
        assert_eq!(
            package.validate("0.4.0", &url, " "),
            Err(UpdateError::Invalid)
        );
        for bad in [
            url.replace("https:", "http:"),
            url.replace("github.com", "github.com.example"),
            url.replace("cyhmforever-star", "another-owner"),
            url.replace("v0.4.0", "v0.3.0"),
            url.replace(file, if file == MSI { EXE } else { MSI }),
            format!("{url}?source=other"),
            format!("{url}#extra"),
        ] {
            assert_eq!(
                package.validate("0.4.0", &bad, "sig"),
                Err(UpdateError::Invalid)
            );
        }
    }
    assert!(Package::for_bundle(Some("darwin-x86_64"), None).is_err());
}

#[test]
fn only_one_action_and_only_the_offered_version() {
    let updates = Updates::default();
    let mut session = updates.begin().unwrap();
    assert!(matches!(updates.begin(), Err(UpdateError::Busy)));
    assert_eq!(session.signature_for("0.4.0"), Err(UpdateError::Stale));
    *session = Session::Offered {
        version: "0.4.0".into(),
        signature: "sig".into(),
    };
    drop(session);
    let session = updates.begin().unwrap();
    assert_eq!(session.signature_for("0.4.1"), Err(UpdateError::Stale));
    assert_eq!(session.signature_for("0.4.0"), Ok("sig"));
}

#[test]
fn ipc_errors_never_include_plugin_details() {
    for (err, code) in [
        (PluginError::Network("private URL".into()), "unavailable"),
        (PluginError::SignatureUtf8("signature".into()), "invalid"),
        (PluginError::MissingSignedVersion, "invalid"),
        (
            PluginError::SignedVersionMismatch {
                signed: "0.2.0".into(),
                announced: "0.4.0".into(),
            },
            "invalid",
        ),
        (
            PluginError::Io(std::io::Error::other("path")),
            "installFailed",
        ),
    ] {
        assert_eq!(json!(UpdateError::from(err)), code);
    }
    assert_eq!(json!(UpdateError::Busy), "busy");
    assert_eq!(json!(UpdateError::Stale), "stale");
    assert_eq!(json!(UpdateError::QueueActive), "queueActive");
}

#[test]
fn new_work_during_download_prevents_even_entering_the_installer() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let core = core(StudioDb::open(&path).unwrap());
    assert!(core.can_install_update().unwrap());
    let (download, rx) = transfer();
    core.pause_queue().unwrap();
    let recipe = GenerationRecipe::default();
    let token = core.estimate_cost(&recipe).unwrap().allow_paid_spend_token;
    let mut item = core.enqueue_generation(recipe, 1, token).unwrap().remove(0);
    item.status = QueueStatus::Pending;
    store::update_queue_item(core.db(), &item).unwrap();
    let result = download.install_verified(&core, &mut Session::Idle, || panic!(), || panic!());
    assert_eq!(result, Err(UpdateError::QueueActive));
    assert_locked(&path);
    assert_eq!(rx.try_iter().last().unwrap()["stage"], "downloading");
}

#[test]
fn rejected_installer_launch_keeps_database_and_offer_but_releases_both_guards() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let core = core(StudioDb::open(&path).unwrap());
    let updates = Updates::default();
    let mut session = updates.begin().unwrap();
    *session = Session::Offered {
        version: "0.4.0".into(),
        signature: "sig".into(),
    };
    let (mut download, rx) = transfer();
    download.chunk(3, None);
    download.chunk(5, None);
    let result = download.install_verified(
        &core,
        &mut session,
        || {
            assert!(!core.can_install_update().unwrap());
            assert!(matches!(updates.begin(), Err(UpdateError::Busy)));
            // ShellExecuteW rejected the launch (SE_ERR_ACCESSDENIED).
            Err(PluginError::Io(std::io::ErrorKind::PermissionDenied.into()))
        },
        || panic!(),
    );
    assert_eq!(result, Err(UpdateError::InstallFailed));
    assert_eq!(
        rx.try_iter().last().unwrap(),
        json!({"stage":"installing", "downloaded":8, "total":null})
    );
    drop(session);
    assert_locked(&path);
    assert!(core.list_queue().is_ok());
    assert!(core.can_install_update().unwrap());
    let retry = updates.begin().unwrap();
    assert_eq!(retry.signature_for("0.4.0"), Ok("sig"));
    assert!(core.reserve_update_install().unwrap().is_some());
}

#[cfg(not(windows))]
#[test]
fn restart_can_open_the_database_before_the_old_core_drops() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let old = core(StudioDb::open(&path).unwrap());
    let (download, _rx) = transfer();
    download
        .install_verified(
            &old,
            &mut Session::Idle,
            || {
                assert_locked(&path);
                Ok(())
            },
            || {
                let next = core(StudioDb::open(&path).unwrap());
                assert!(next.can_install_update().unwrap());
                assert!(old.resume_queue(None).is_err());
                assert!(old.update_settings(old.settings()).is_err());
                assert_locked(&path);
            },
        )
        .unwrap();
}

#[test]
fn successful_install_keeps_both_guards_through_restart_and_reports_cumulative_bytes() {
    let core = core(StudioDb::in_memory().unwrap());
    let updates = Updates::default();
    let mut session = updates.begin().unwrap();
    let (mut download, rx) = transfer();
    download.chunk(3, Some(8));
    download.chunk(5, Some(8));
    let restarted = Cell::new(false);
    download
        .install_verified(
            &core,
            &mut session,
            || Ok(()),
            || {
                assert!(!core.can_install_update().unwrap());
                restarted.set(true);
            },
        )
        .unwrap();
    drop(session);
    assert!(matches!(updates.begin(), Err(UpdateError::Busy)));
    assert!(core.resume_queue(None).is_err());
    assert_eq!(restarted.get(), !cfg!(windows));
    let mut expected = vec![
        json!({"stage":"downloading", "downloaded":0, "total":null}),
        json!({"stage":"downloading", "downloaded":3, "total":8}),
        json!({"stage":"downloading", "downloaded":8, "total":8}),
        json!({"stage":"installing", "downloaded":8, "total":8}),
    ];
    if !cfg!(windows) {
        expected.push(json!({"stage":"restarting", "downloaded":8, "total":8}));
    }
    assert_eq!(rx.try_iter().collect::<Vec<_>>(), expected);
}
