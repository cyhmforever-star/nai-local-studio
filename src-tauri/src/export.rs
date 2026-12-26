//! The WebView selects a resource, not a destination. Only a native save
//! dialog can supply a path; a cancelled or failed save never replaces a file.
use crate::{domain::VibeItem, StudioCore, StudioError, StudioResult};
use std::{io::Write, path::PathBuf};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

fn save_new(
    selected: Option<PathBuf>,
    extension: &str,
    render: impl FnOnce() -> StudioResult<Vec<u8>>,
) -> StudioResult<bool> {
    let Some(path) = selected else {
        return Ok(false);
    };
    if !path.is_absolute()
        || path
            .file_name()
            .is_none_or(|s| s.to_string_lossy().contains(':'))
        || path
            .extension()
            .and_then(|s| s.to_str())
            .is_none_or(|s| !s.eq_ignore_ascii_case(extension))
    {
        return Err(StudioError::Validation(format!(
            "请选择本地 .{extension} 文件。"
        )));
    }
    let parent = path.parent().ok_or(StudioError::InvalidArchiveDirectory)?;
    let bytes = render()?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(&path).map_err(|err| {
        if err.error.kind() == std::io::ErrorKind::AlreadyExists {
            StudioError::Validation("目标文件已存在，请使用新的文件名。".into())
        } else {
            StudioError::from(err.error)
        }
    })?;
    Ok(true)
}

async fn save_dialog(
    app: AppHandle,
    extension: &'static str,
    render: impl FnOnce() -> StudioResult<Vec<u8>> + Send + 'static,
) -> StudioResult<bool> {
    tauri::async_runtime::spawn_blocking(move || {
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
        let target = app
            .dialog()
            .file()
            .set_title("导出 Vibe · 另存为新文件")
            .add_filter("NovelAI Vibe", &[extension])
            .set_file_name(format!("Vibe-{stamp}.{extension}"))
            .blocking_save_file();
        let local = match target {
            None => None,
            Some(FilePath::Path(path)) => Some(path),
            Some(FilePath::Url(_)) => return Err(StudioError::InvalidArchiveDirectory),
        };
        save_new(local, extension, render)
    })
    .await
    .map_err(|_| StudioError::Io("Export interrupted".into()))?
}

#[tauri::command]
pub async fn save_vibe_bundle(
    app: AppHandle,
    core: State<'_, StudioCore>,
    vibes: Vec<VibeItem>,
    include_sources: Option<bool>,
) -> StudioResult<bool> {
    let core = core.inner().clone();
    let bundle = vibes.len() > 1;
    let extension = if bundle {
        "naiv4vibebundle"
    } else {
        "naiv4vibe"
    };
    save_dialog(app, extension, move || {
        core.export_vibe_bundle_with_sources(vibes, bundle, include_sources.unwrap_or(false))
            .map(String::into_bytes)
    })
    .await
}

#[tauri::command]
pub async fn save_archived_vibe_png(
    app: AppHandle,
    core: State<'_, StudioCore>,
    id: String,
) -> StudioResult<bool> {
    let core = core.inner().clone();
    save_dialog(app, "png", move || {
        core.require_current_archive(&id)?;
        core.export_archived_vibe_png(&id)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::StudioDb,
        domain::{EncodedVibePayload, ModelId},
        gateway::FakeNovelAiGateway,
        vault::MemoryCredentialVault,
        vibe::{image_vibe, import_naiv4vibe, params_key},
    };
    use std::{fs, io::Cursor, sync::Arc};

    #[test]
    fn missing_active_vector_requires_explicit_source_export() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("synthetic.naiv4vibe");
        let gateway = Arc::new(FakeNovelAiGateway::default());
        let core = StudioCore::new(
            StudioDb::in_memory().unwrap(),
            Arc::new(MemoryCredentialVault::default()),
            gateway.clone(),
        )
        .unwrap();
        let mut png = Cursor::new(Vec::new());
        image::RgbaImage::new(2, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let model = ModelId::V45Full;
        let mut vibe = image_vibe("Synthetic".into(), model, png.get_ref()).unwrap();
        vibe.mask = Some("bWFzaw==".into());
        for with_inactive_vector in [false, true] {
            if with_inactive_vector {
                vibe.encodings.push(EncodedVibePayload {
                    model,
                    params_sha256: params_key(0.99, vibe.mask.as_deref()),
                    encoding: "other-settings".into(),
                });
            }
            let res = save_new(Some(path.clone()), "naiv4vibe", || {
                core.export_vibe_bundle(vec![vibe.clone()], false)
                    .map(String::into_bytes)
            });
            assert!(
                matches!(res, Err(StudioError::Validation(err)) if err.contains("向量") && err.contains("素材导出模式"))
            );
            assert!(!path.exists());
        }
        assert!(save_new(Some(path.clone()), "naiv4vibe", || {
            core.export_vibe_bundle_with_sources(vec![vibe.clone()], false, true)
                .map(String::into_bytes)
        })
        .unwrap());
        let saved = import_naiv4vibe(&fs::read(path).unwrap()).unwrap();
        assert_eq!(saved, vibe);
        assert!(gateway.calls().is_empty());
    }

    #[test]
    fn cancel_and_invalid_paths_do_not_render_or_write() {
        assert!(!save_new(None, "png", || panic!()).unwrap());
        let dir = tempfile::tempdir().unwrap();
        for path in [
            dir.path().join("test.exe"),
            dir.path().join("file:alt.png"),
            PathBuf::from("relative.png"),
        ] {
            assert!(save_new(Some(path), "png", || panic!()).is_err());
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_save_publishes_all_bytes_once_and_never_replaces_an_original() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("风格.NAIV4VIBE");
        let save = |bytes| save_new(Some(path.clone()), "naiv4vibe", || bytes);
        assert!(save(Err(StudioError::Database)).is_err());
        assert!(!path.exists());
        assert!(save(Ok(vec![1, 2, 3])).unwrap());
        assert!(save(Ok(vec![4])).is_err());
        assert_eq!(fs::read(&path).unwrap(), [1, 2, 3]);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            let link = dir.path().join("link.png");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(save_new(Some(link), "png", || Ok(vec![9])).is_err());
            assert_eq!(fs::read(path).unwrap(), [1, 2, 3]);
        }
    }
}
