//! One worker owns each claim from Pending through settlement. Only an explicit
//! 429 may be retried; in particular, a lost paid Vibe response stops dependents.
mod edit;

use super::{
    archive_recovery::{self, ArchiveJob, RECEIVED, UNAVAILABLE},
    store, sweeps, GenerationQueue, QueueState, SweepContext,
};
use crate::{
    archive::{archive_png_as, read_indexed_png},
    domain::{ModelId, QueueItem, QueueStatus, ResolvedPrompt, VibeItem},
    gateway::PreviewCallback,
    library::apply_snippets_and_wildcards,
    pricing::has_opus_quota,
    protocol::{prompt::flatten_outfit, request::prepare_generation_request},
    studio::StudioCore,
    vibe::{encode_or_get_cached_vibe, is_vibe_cached},
    xy::{encode_archival_grid, render_xy_grid},
    StudioError, StudioResult,
};
use rand::{rngs::StdRng, SeedableRng};
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use uuid::Uuid;

const MAX_RATE_LIMIT_RETRIES: u32 = 3;

impl GenerationQueue {
    pub(super) fn start_worker_if_idle(&self, core: StudioCore) {
        let mut state = self.state.lock();
        if state.installing_update
            || state.worker_active
            || (state.paused && !matches!(store::next_pending_archive(core.db()), Ok(Some(_))))
        {
            return;
        }
        state.worker_active = true;
        self.active_tx.send_replace(true);
        drop(state);
        // Sync IPC commands may run on the WebView thread, outside any Tokio context.
        tauri::async_runtime::spawn(
            Worker {
                core,
                owns_slot: true,
            }
            .run(),
        );
    }

    fn release(&self, state: &mut QueueState) {
        state.worker_active = false;
        self.active_tx.send_replace(false);
    }
}

struct Worker {
    core: StudioCore,
    owns_slot: bool,
}

impl Drop for Worker {
    fn drop(&mut self) {
        if self.owns_slot {
            let queue = self.core.queue();
            queue.release(&mut queue.state.lock());
        }
    }
}

impl Worker {
    fn claim(&mut self, refresh_due: bool) -> StudioResult<Option<(QueueItem, Uuid)>> {
        let queue = self.core.queue();
        let mut state = queue.state.lock();
        let next = if state.paused {
            store::next_pending_archive(self.core.db())?
        } else {
            store::next_pending_queue_item(self.core.db())?
        };
        if let Some(mut item) = next {
            item.status = QueueStatus::Running;
            item.error = None;
            store::update_queue_item(self.core.db(), &item)?;
            state.cancel_requested = None;
            return Ok(Some((item, self.core.credential_scope())));
        }
        // Stay active until the final account read settles. New submissions
        // during that read will be picked up by our next claim.
        if refresh_due {
            return Ok(None);
        }
        // Release atomically with the empty check. A successor can start as soon
        // as the lock is dropped; our Drop must not clear that worker's slot.
        self.owns_slot = false;
        queue.release(&mut state);
        Ok(None)
    }

    async fn run(mut self) {
        if let Err(err) = self.drain().await {
            // A failed local transition must never be followed by another POST.
            self.core.queue().state.lock().paused = true;
            eprintln!("Queue stopped: {err}");
        }
    }

    async fn drain(&mut self) -> StudioResult<()> {
        // A Pending snapshot does not guarantee another preflight: the next
        // item can be paused, cancelled or fail local validation.
        let mut deferred_refresh = None;
        loop {
            let Some((mut item, scope)) = self.claim(deferred_refresh.is_some())? else {
                let Some(scope) = deferred_refresh.take() else {
                    return Ok(());
                };
                if scope == self.core.credential_scope() {
                    self.core.refresh_account_state_best_effort().await;
                }
                continue;
            };
            let core = &self.core;
            core.event_sink().emit_queue(core.list_queue()?);
            let job = archive_recovery::lookup(core.db(), &item.id)?;
            let local_grid_retry = job.is_none() && sweeps::has_archived_cell(&item);
            let local_only = job.is_some() || local_grid_retry;
            let result = if super::retouch::is_id(&item.id) {
                edit::execute(core, &mut item, scope, job, &mut deferred_refresh).await
            } else if local_grid_retry {
                finish_xy_cell(core, None, &item).map(|()| false)
            } else {
                execute(core, &mut item, scope, job, &mut deferred_refresh).await
            };
            let pause = match result {
                Ok(pause_remaining) => {
                    item.status = QueueStatus::Completed;
                    pause_remaining
                }
                Err(failure) => {
                    item.status = failure.status;
                    item.error = failure.message;
                    failure.pause_remaining
                }
            };
            let items = {
                let mut state = core.queue().state.lock();
                // A failed grid still has all of its original PNGs on disk. An
                // incomplete sample archive is MaybeProcessed and must stay staged.
                if item.status == QueueStatus::Completed
                    || (item.status == QueueStatus::Failed && sweeps::has_archived_cell(&item))
                {
                    store::finish_archived_item(core.db(), &item)?;
                } else {
                    store::update_queue_item(core.db(), &item)?;
                }
                state.cancel_requested = None;
                if pause {
                    let items = store::transition_status_bulk(
                        core.db(),
                        QueueStatus::Pending,
                        QueueStatus::Paused,
                    )?;
                    state.paused |= items.iter().any(|i| i.status == QueueStatus::Paused);
                    items
                } else {
                    core.list_queue()?
                }
            };
            let more = items.iter().any(|i| i.status == QueueStatus::Pending);
            core.event_sink().emit_queue(items);
            if !local_only
                && item.status == QueueStatus::Completed
                && item.estimated_anlas > 0
                && scope == core.credential_scope()
            {
                deferred_refresh = None;
                core.refresh_account_state_best_effort().await;
            }
            let interval_ms = core.settings().request_interval_ms;
            if more && interval_ms > 0 {
                tokio::time::sleep(Duration::from_millis(u64::from(interval_ms))).await;
            }
        }
    }
}

struct Failure {
    status: QueueStatus,
    message: Option<String>,
    pause_remaining: bool,
}

impl Failure {
    fn pause(message: impl ToString) -> Self {
        Self {
            status: QueueStatus::Paused,
            message: Some(message.to_string()),
            pause_remaining: true,
        }
    }

    fn uncertain(message: impl ToString, pause_remaining: bool) -> Self {
        Self {
            status: QueueStatus::MaybeProcessed,
            message: Some(message.to_string()),
            pause_remaining,
        }
    }
}

impl From<StudioError> for Failure {
    fn from(error: StudioError) -> Self {
        if let StudioError::MaybeProcessed(message) = error {
            return Self::uncertain(message, true);
        }
        Self {
            status: QueueStatus::Failed,
            pause_remaining: matches!(
                error,
                StudioError::InsufficientAnlas
                    | StudioError::Unauthorized
                    | StudioError::MissingToken
                    | StudioError::VaultUnavailable
                    | StudioError::Database
            ),
            message: Some(error.to_string()),
        }
    }
}

struct Request<'a> {
    core: &'a StudioCore,
    scope: Uuid,
    id: &'a str,
    model: ModelId,
    discounted: bool,
    paid: bool,
    deferred_refresh: &'a mut Option<Uuid>,
}

impl Request<'_> {
    fn check(&self) -> Result<(), Failure> {
        if self.core.queue().state.lock().cancel_requested.as_deref() == Some(self.id) {
            return Err(Failure {
                status: QueueStatus::Cancelled,
                message: None,
                pause_remaining: false,
            });
        }
        if self.scope != self.core.credential_scope() {
            return Err(Failure::pause("凭据已更改，请核对当前账号后继续。"));
        }
        Ok(())
    }

    async fn refresh_quota(&mut self) -> Result<(), Failure> {
        // This read also settles any previous spend. On failure the account
        // is invalidated and the queue pauses, without another automatic read.
        *self.deferred_refresh = None;
        self.core
            .refresh_account_state()
            .await
            .map(|_| ())
            .map_err(|err| {
                Failure::pause(format!(
                    "无法核实免费额度，已暂停发送。请刷新账户后继续：{err}"
                ))
            })
    }

    async fn send<T, F: Future<Output = StudioResult<T>>>(
        &mut self,
        source: Option<&VibeItem>,
        mut send: impl FnMut() -> F,
    ) -> Result<T, Failure> {
        // A cache hit never buys a vector, even if generation itself is paid.
        let affects_account = match source {
            Some(vibe) => self.paid && !is_vibe_cached(self.core.db(), vibe, self.model)?,
            None => self.paid || self.model.is_v5(),
        };
        let vibe = source.is_some();
        let mut attempt = 0;
        loop {
            self.check()?;
            // The last preflight can be superseded by a manual refresh, an
            // expiry or a 429 backoff. Check again for every outbound attempt.
            if self.discounted && !has_opus_quota(self.core.account_state().as_ref(), self.model) {
                return Err(Failure::pause("免费额度已变化，请重新确认费用后继续。"));
            }
            let outcome = match send().await {
                Ok(result) => Ok(result),
                Err(StudioError::Unauthorized) => {
                    *self.deferred_refresh = None;
                    self.core.reject_credential(self.scope);
                    return Err(StudioError::Unauthorized.into());
                }
                Err(StudioError::RateLimited) if attempt < MAX_RATE_LIMIT_RETRIES => {
                    tokio::time::sleep(self.core.queue().retry_base_backoff() * (1_u32 << attempt))
                        .await;
                    attempt += 1;
                    self.check()?;
                    if self.discounted {
                        self.refresh_quota().await?;
                    }
                    continue;
                }
                Err(StudioError::MaybeProcessed(message)) => Err(Failure::uncertain(message, vibe)),
                Err(err @ (StudioError::Network | StudioError::HttpStatus(408 | 500..=599)))
                    if vibe || self.paid =>
                {
                    let stage = if vibe { "Vibe 编码" } else { "图像生成" };
                    Err(Failure::uncertain(
                        format!("{stage}结果不明，请核对余额后再重试：{err}"),
                        vibe,
                    ))
                }
                Err(err) => return Err(err.into()),
            };
            // A successful or ambiguous POST can consume credit even if
            // cancellation or a later failure prevents an archive event.
            if affects_account {
                *self.deferred_refresh = Some(self.scope);
            }
            return outcome;
        }
    }
}

async fn generate_and_stage(
    core: &StudioCore,
    item: &mut QueueItem,
    scope: Uuid,
    deferred_refresh: &mut Option<Uuid>,
) -> Result<(PathBuf, ModelId, usize, bool), Failure> {
    let token = core.require_token()?;
    let archive_dir = core
        .writable_archive_dir()
        .map_err(|err| Failure::pause(format!("归档目录不可写，请检查目录后继续：{err}")))?;
    let mut rng = StdRng::from_entropy();
    let expanded = apply_snippets_and_wildcards(core.db(), &item.recipe, &mut rng)?;
    let prepared = prepare_generation_request(&expanded, &mut rng)?;
    let mut request = Request {
        core,
        scope,
        id: &item.id,
        model: expanded.model,
        paid: item.estimated_anlas > 0,
        discounted: false,
        deferred_refresh,
    };
    request.check()?;
    // A cached discount or a presumed cache hit is not permission to spend more.
    // Check the subscription only when a full-price request could exceed consent.
    let mut price = core.quote(&[&item.recipe])?;
    if price.estimate.total_anlas + price.opus_discount > item.estimated_anlas {
        request.refresh_quota().await?;
        request.check()?;
        price = core.quote(&[&item.recipe])?;
    }
    let actual = price.estimate.total_anlas;
    if actual > item.estimated_anlas {
        return Err(Failure::pause(format!(
            "预计费用已从 {} 增至 {actual} Anlas，请重新确认后继续。",
            item.estimated_anlas
        )));
    }
    if actual != item.estimated_anlas {
        item.estimated_anlas = actual;
        store::update_queue_item(core.db(), item)?;
    }
    request.paid = actual > 0;
    request.discounted = price.opus_discount > 0;

    let mut encodings = Vec::with_capacity(prepared.vibes.len());
    for &vibe in &prepared.vibes {
        let encoded = request
            .send(Some(vibe), || {
                encode_or_get_cached_vibe(
                    core.db(),
                    core.gateway().as_ref(),
                    &token,
                    vibe,
                    expanded.model,
                )
            })
            .await?;
        encodings.push(encoded.encoding);
    }
    if request.discounted && !encodings.is_empty() {
        request.check()?;
        request.refresh_quota().await?;
    }
    let compiled = prepared.finish(encodings)?;
    item.resolved = Some(compiled.resolved.clone());
    request.check()?;
    store::update_queue_item(core.db(), item)?;
    core.event_sink().emit_queue(core.list_queue()?);
    let sink = core.event_sink();
    let preview: PreviewCallback = Arc::new(move |frame| sink.emit_denoising_frame(frame));
    let stream = core.settings().stream_previews;
    archive_recovery::begin(core.db(), &item.id, compiled.effective_model)?;
    let response = request
        .send(None, || {
            core.gateway().generate_image_with_status(
                &token,
                compiled.request.clone(),
                stream,
                preview.clone(),
            )
        })
        .await;
    let response = match response {
        Ok(response) => response,
        Err(failure) => {
            archive_recovery::forget_failed_request(core.db(), &item.id)
                .map_err(|_| Failure::uncertain(UNAVAILABLE, true))?;
            return Err(failure);
        }
    };
    // A response already received must be staged even if cancellation raced it.
    archive_recovery::stage(core.db(), &item.id, &response.artifact.images)
        .map_err(|message| staging_failure(core, &item.id, message))?;
    Ok((
        archive_dir,
        compiled.effective_model,
        response.artifact.images.len(),
        response.interrupted,
    ))
}

fn staging_failure(core: &StudioCore, id: &str, message: String) -> Failure {
    // A full disk can also prevent the following status checkpoint. Show
    // the staging error without claiming a durable status change yet.
    if let Ok(mut items) = core.list_queue() {
        if let Some(row) = items.iter_mut().find(|row| row.id == id) {
            row.error = Some(message.clone());
            core.event_sink().emit_queue(items);
        }
    }
    Failure::uncertain(message, true)
}

async fn execute(
    core: &StudioCore,
    item: &mut QueueItem,
    scope: Uuid,
    job: Option<ArchiveJob>,
    deferred_refresh: &mut Option<Uuid>,
) -> Result<bool, Failure> {
    let (dir, model, count, interrupted) = match job {
        Some(ArchiveJob::Received { model, count }) => (None, model, count, false),
        Some(ArchiveJob::Attempted) => return Err(Failure::uncertain(UNAVAILABLE, true)),
        None => {
            let (dir, model, count, interrupted) =
                generate_and_stage(core, item, scope, deferred_refresh).await?;
            (Some(dir), model, count, interrupted)
        }
    };
    if count == 0 {
        return Err(Failure::uncertain(
            "服务未返回图片；不会重新发送此队列项，请核对余额。",
            true,
        ));
    }
    archive_recovery::archive_received(core, item, dir.as_deref(), model, count)
        .map_err(|err| Failure::uncertain(format!("{RECEIVED} 归档失败：{err}"), true))?;
    let wrong_count = count != item.recipe.n_samples as usize;
    if wrong_count {
        item.error = Some("返回图片数量与请求不符，已保留收到的全部图片。请核对余额。".into());
    } else if interrupted {
        item.error = Some("生成响应在结束前中断，已保留收到的全部图片。请核对余额。".into());
    }
    finish_xy_cell(core, dir.as_deref(), item)?;
    Ok(wrong_count || interrupted)
}

/// Also called after a locally retried cell archive succeeds. Never use a
/// gateway response as a grid input: only indexed, verifiable PNGs belong here.
fn finish_xy_cell(core: &StudioCore, dir: Option<&Path>, item: &QueueItem) -> Result<(), Failure> {
    if let (Some(_), Some(archive_id)) = (&item.sweep_id, item.archived_image_ids.first()) {
        if let Some(done) =
            sweeps::record_cell(core.db(), item, archive_id).map_err(grid_failure)?
        {
            if done.grid_archive_id.is_none() {
                archive_grid(core, dir, done).map_err(grid_failure)?;
            }
        }
    }
    Ok(())
}

fn grid_failure(err: StudioError) -> Failure {
    Failure {
        status: QueueStatus::Failed,
        message: Some(format!("单图已保存，XY 拼图失败；重试只在本地合成：{err}")),
        pause_remaining: matches!(err, StudioError::Database),
    }
}

fn archive_grid(core: &StudioCore, dir: Option<&Path>, done: SweepContext) -> StudioResult<()> {
    use crate::{
        archive::{indexed_image, ArchiveDestination},
        vibe::image_sha256,
    };
    use rusqlite::OptionalExtension;

    let db = core.db();
    let id = Uuid::parse_str(&done.sweep_id).map_err(|_| StudioError::Database)?;
    let id = format!("xy-grid-{}", id.simple());
    let prompt = if done.base_recipe.prompt.trim().is_empty() {
        "xy-grid".to_owned()
    } else {
        format!("xy-grid, {}", done.base_recipe.prompt.trim())
    };
    let resolved = ResolvedPrompt {
        prompt,
        negative_prompt: done.base_recipe.negative_prompt.clone(),
        seed: done.seed,
        // A sheet describes the authored base across all cells. Flatten the
        // snapshots without re-drawing any cell's wildcards or inline choices.
        characters: done
            .base_recipe
            .characters
            .iter()
            .map(flatten_outfit)
            .collect(),
    };
    let output = sweeps::grid_output(db, &done.sweep_id)?;
    let (output, png) = match output.as_ref().map(sweeps::GridOutput::read_png) {
        Some(Ok(Some(bytes))) => (output.ok_or(StudioError::Database)?, bytes),
        Some(Err(err)) => return Err(err),
        Some(Ok(None)) | None => {
            let path = match output {
                Some(output) => output.path,
                None => {
                    let dir =
                        dir.map_or_else(|| core.writable_archive_dir(), |dir| Ok(dir.into()))?;
                    dir.join(format!("NAI_{id}.png"))
                        .into_os_string()
                        .into_string()
                        .map_err(|_| StudioError::InvalidArchiveDirectory)?
                }
            };
            let canvas = render_xy_grid(
                (done.cols, done.rows),
                &done.x_title,
                done.y_title.as_deref(),
                &done.x_labels,
                &done.y_labels,
                |index| {
                    let id = done
                        .cells
                        .get(index)
                        .and_then(|cell| cell.archived_image_id.as_deref())
                        .ok_or(StudioError::Database)?;
                    read_indexed_png(db, id)
                },
            )?;
            let png = encode_archival_grid(canvas, &done.base_recipe, &resolved)?;
            let output = sweeps::GridOutput {
                path,
                sha256: image_sha256(&png),
            };
            sweeps::reserve_grid(db, &done.sweep_id, &output)?;
            (output, png)
        }
    };
    let grid = match archive_png_as(
        db,
        ArchiveDestination::Staged {
            id: &id,
            path: Path::new(&output.path),
        },
        &png,
        &done.base_recipe,
        &resolved,
        done.base_recipe.model,
        None,
    ) {
        Err(StudioError::Database) => {
            // A manual directory scan may have indexed the published sheet
            // first. Adopt only the exact reserved path and verified bytes.
            let indexed_id: Option<String> = db
                .connection()
                .query_row(
                    "SELECT id FROM archived_images WHERE path=?1",
                    [&output.path],
                    |row| row.get(0),
                )
                .optional()?;
            let indexed_id = indexed_id.ok_or(StudioError::Database)?;
            if read_indexed_png(db, &indexed_id)? != png {
                return Err(StudioError::Database);
            }
            indexed_image(db, &indexed_id)?
        }
        result => result?,
    };
    sweeps::record_grid(db, &done.sweep_id, &grid.id)?;
    core.event_sink().emit_archive_indexed(grid);
    Ok(())
}
