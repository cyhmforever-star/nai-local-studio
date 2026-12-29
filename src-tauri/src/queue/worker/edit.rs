//! A fresh retouch may contact the gateway. A reserved one can only recover
//! local output, even after restart, source deletion or credential rotation.
use super::{staging_failure, Failure, Request};
use crate::{
    domain::{CostEstimate, ModelId, QueueItem, QueueStatus},
    metadata::extract_raw_metadata,
    protocol::presets::MAX_SEED,
    queue::{
        archive_recovery::{self, ArchiveJob, RECEIVED, UNAVAILABLE},
        retouch::{clear_inputs, Snapshot},
        store,
    },
    retouch::RetouchTool,
    retouch_history::{self, VersionInput},
    retouch_pixels,
    retouch_tools::{self, RetouchResponse},
    vibe::image_sha256,
    StudioCore, StudioError, StudioResult,
};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
struct ResponseInfo {
    roles: Vec<String>,
    interrupted: bool,
}

fn uses_free_generation(quote: &CostEstimate) -> bool {
    quote
        .line_items
        .iter()
        .any(|line| line.label == "Opus free generation" && line.quantity > 0)
}

/// Variations can return in a different order or as a partial group. Never
/// infer a seed from the sample ordinal or import the server's recipe. The
/// request seed remains the fallback if the PNG has no valid sample seed.
fn variation_seed(png: &[u8]) -> Option<u64> {
    #[derive(Deserialize)]
    struct Seed {
        seed: u64,
    }
    let fields = extract_raw_metadata(png).ok()?;
    let sample: Seed = serde_json::from_str(fields.get("Comment")?).ok()?;
    (sample.seed <= MAX_SEED).then_some(sample.seed)
}

impl ResponseInfo {
    fn from_response(response: &RetouchResponse) -> Self {
        let count = response.artifact.images.len();
        let mut interrupted = response.interrupted || response.roles.len() != count;
        let roles = (0..count)
            .map(|i| {
                if let Some(role) = response.roles.get(i).filter(|r| {
                    !r.trim().is_empty() && r.len() <= 256 && !r.contains(char::is_control)
                }) {
                    role.clone()
                } else {
                    interrupted = true;
                    format!("结果 {}", i + 1)
                }
            })
            .collect();
        Self { roles, interrupted }
    }
}

async fn generate_and_stage(
    core: &StudioCore,
    item: &mut QueueItem,
    snapshot: &Snapshot,
    scope: Uuid,
    deferred_refresh: &mut Option<Uuid>,
) -> Result<(PathBuf, ModelId, usize), Failure> {
    let token = core.require_token()?;
    let dir = core
        .writable_archive_dir()
        .and_then(|dir| retouch_history::history_dir(&dir).map(|_| dir))
        .map_err(|err| {
            Failure::pause(format!("微调历史目录不可写，请检查归档目录后继续：{err}"))
        })?;
    let (quote, source) = snapshot.quote_source(core, scope)?;
    if quote.total_anlas > item.estimated_anlas {
        return Err(Failure::pause(format!(
            "微调预计费用已从 {} 增至 {} Anlas，请重新确认后继续。",
            item.estimated_anlas, quote.total_anlas
        )));
    }
    let prepared = retouch_tools::prepare_with_resolved(
        &snapshot.draft,
        &source,
        snapshot.recipe.as_ref(),
        snapshot.source_resolved,
    )?;
    let model = prepared.effective_model;
    item.recipe = prepared.recipe;
    clear_inputs(&mut item.recipe);
    item.resolved = Some(prepared.resolved);
    item.estimated_anlas = quote.total_anlas;
    let mut request = Request {
        core,
        scope,
        id: &item.id,
        model,
        paid: quote.total_anlas > 0,
        discounted: uses_free_generation(&quote),
        deferred_refresh,
    };
    request.check()?;
    store::update_queue_item(core.db(), item)?;
    core.event_sink().emit_queue(core.list_queue()?);
    let local = retouch_tools::is_local(snapshot.draft.tool);
    archive_recovery::reserve(
        core.db(),
        &item.id,
        model,
        local.then_some(source.as_slice()),
    )?;
    drop(source);
    let reply = request
        .send(None, || async {
            // A malformed successful response is just as ambiguous as a dropped
            // connection. No fallback route or second generation is permitted.
            core.gateway()
                .retouch_image(&token, prepared.request.clone())
                .await
                .map_err(|error| {
                    if matches!(error, StudioError::Protocol(_)) {
                        StudioError::MaybeProcessed("无法验证微调响应，请先核对余额。".into())
                    } else {
                        error
                    }
                })
        })
        .await;
    let response = match reply {
        Ok(response) => response,
        Err(mut failure) if failure.status == QueueStatus::MaybeProcessed => {
            failure.pause_remaining = true;
            failure.message = Some(UNAVAILABLE.into());
            return Err(failure);
        }
        Err(failure) => {
            archive_recovery::forget_failed_request(core.db(), &item.id)
                .map_err(|_| Failure::uncertain(UNAVAILABLE, true))?;
            return Err(failure);
        }
    };
    let metadata = serde_json::to_string(&ResponseInfo::from_response(&response))
        .map_err(|_| Failure::uncertain(UNAVAILABLE, true))?;
    let images = &response.artifact.images;
    // Always persist the actual response before resizing, compositing or
    // publishing. A cancellation racing the response must not discard it.
    archive_recovery::stage_response(core.db(), &item.id, images, Some(&metadata))
        .map_err(|message| staging_failure(core, &item.id, message))?;
    Ok((dir, model, images.len()))
}

fn archive_versions(
    core: &StudioCore,
    item: &mut QueueItem,
    snapshot: &Snapshot,
    dir: Option<&Path>,
    model: ModelId,
    count: usize,
) -> StudioResult<ResponseInfo> {
    let samples = archive_recovery::staged_samples(core, &item.id, count)?;
    let (raw, source): (String, Option<Vec<u8>>) = core.db().connection().query_row(
        "SELECT response_json,source_png FROM queue_retouch WHERE item_id=?1",
        [&item.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let info: ResponseInfo = serde_json::from_str(&raw).map_err(|_| StudioError::Database)?;
    let draft = &snapshot.draft;
    if info.roles.len() != count
        || source.is_some() != retouch_tools::is_local(draft.tool)
        || source
            .as_ref()
            .is_some_and(|bytes| image_sha256(bytes) != snapshot.source_sha256)
    {
        return Err(StudioError::Database);
    }
    archive_recovery::publish_samples(core, item, samples, |item, sample, bytes| {
        let mut resolved = Cow::Borrowed(item.resolved.as_ref().ok_or(StudioError::Database)?);
        if draft.tool == RetouchTool::Variation {
            if let Some(seed) = variation_seed(bytes) {
                resolved.to_mut().seed = seed;
            }
        }
        let png = match source.as_ref() {
            Some(source) => Cow::Owned(retouch_pixels::composite(
                source,
                bytes,
                draft.selection.as_ref().ok_or(StudioError::Database)?,
                draft.tool == RetouchTool::Focus,
                draft.blend,
            )?),
            None => Cow::Borrowed(bytes),
        };
        let path = sample.target_path(core, &item.id, dir, model, resolved.seed)?;
        retouch_history::archive_version(
            core.db(),
            VersionInput {
                id: &sample.id,
                path: &path,
                png: &png,
                recipe: &item.recipe,
                resolved: &resolved,
                model,
                draft,
                root_id: &snapshot.root_id,
                group_id: &item.id,
                ordinal: sample.ordinal as u32,
                role: &info.roles[sample.ordinal],
            },
        )
    })?;
    Ok(info)
}

pub(super) async fn execute(
    core: &StudioCore,
    item: &mut QueueItem,
    scope: Uuid,
    job: Option<ArchiveJob>,
    deferred_refresh: &mut Option<Uuid>,
) -> Result<bool, Failure> {
    let snapshot = Snapshot::load(core.db(), &item.id).map_err(|error| {
        if job.is_some() {
            Failure::uncertain(format!("微调暂存记录损坏，不会重发。{error}"), true)
        } else {
            error.into()
        }
    })?;
    let (dir, model, count) = match job {
        Some(ArchiveJob::Received { model, count }) => (None, model, count),
        Some(ArchiveJob::Attempted) => return Err(Failure::uncertain(UNAVAILABLE, true)),
        None => {
            let (dir, model, count) =
                generate_and_stage(core, item, &snapshot, scope, deferred_refresh).await?;
            (Some(dir), model, count)
        }
    };
    if count == 0 {
        return Err(Failure::uncertain(UNAVAILABLE, true));
    }
    let info = archive_versions(core, item, &snapshot, dir.as_deref(), model, count)
        .map_err(|err| Failure::uncertain(format!("{RECEIVED} 微调归档失败：{err}"), true))?;
    let incomplete = !retouch_tools::valid_count(&snapshot.draft, count);
    if incomplete || info.interrupted {
        item.error =
            Some("微调响应中断或数量与请求不符，已保留收到的图片，不会补发。请核对余额。".into());
    }
    Ok(incomplete || info.interrupted)
}
