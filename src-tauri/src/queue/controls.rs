//! Queue commands serialize read/modify/write with worker claims. No lock is
//! held over network I/O, and a running request stays non-removable until settled.
use super::{
    archive_recovery::{self, ArchiveJob, RECEIVED, UNAVAILABLE},
    store, GenerationQueue, QueueState,
};
use crate::{
    domain::{QueueItem, QueueStatus},
    studio::StudioCore,
    StudioError, StudioResult,
};

impl GenerationQueue {
    /// Serialize credential rotation with enqueue and claim: older unsent work
    /// must not inherit a replacement credential. Already sent requests settle.
    pub(crate) fn change_credential(
        &self,
        core: &StudioCore,
        change: impl FnOnce() -> StudioResult<()>,
    ) -> StudioResult<()> {
        let state = self.state.lock();
        let items =
            store::transition_status_bulk(core.db(), QueueStatus::Pending, QueueStatus::Paused)?;
        let result = change();
        drop(state);
        if !items.is_empty() {
            core.event_sink().emit_queue(items);
        }
        result
    }
}

impl QueueState {
    fn prune_sweeps(&mut self, items: &[QueueItem]) {
        // Once a required, unfinished cell has been removed the grid cannot finish.
        self.sweeps.retain(|_, sweep| {
            sweep
                .item_ids
                .iter()
                .zip(&sweep.cell_pngs)
                .all(|(id, png)| png.is_some() || items.iter().any(|item| item.id == *id))
        });
    }
}

impl StudioCore {
    pub fn list_queue(&self) -> StudioResult<Vec<QueueItem>> {
        store::load_queue_items(self.db())
    }

    fn queue_item(&self, id: &str) -> StudioResult<QueueItem> {
        store::load_queue_item(self.db(), id)?
            .ok_or_else(|| StudioError::NotFound("Queue item".into()))
    }

    pub fn pause_queue(&self) -> StudioResult<Vec<QueueItem>> {
        let mut state = self.queue().state.lock();
        let items =
            store::transition_status_bulk(self.db(), QueueStatus::Pending, QueueStatus::Paused)?;
        state.paused = true;
        drop(state);
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    pub fn resume_queue(
        &self,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        let mut state = self.queue().state.lock();
        let mut items = self.list_queue()?;
        let mut runnable: Vec<_> = items
            .iter_mut()
            .filter(|i| matches!(i.status, QueueStatus::Paused | QueueStatus::Pending))
            .collect();
        let mut network = Vec::new();
        for item in &mut runnable {
            match archive_recovery::lookup(self.db(), &item.id)? {
                Some(ArchiveJob::Received { count, .. }) if count > 0 => {
                    item.status = QueueStatus::Pending;
                    item.error = None;
                }
                Some(_) => {
                    item.status = QueueStatus::MaybeProcessed;
                    item.error = Some(UNAVAILABLE.into());
                }
                None if !item.archived_image_ids.is_empty() => {
                    item.status = QueueStatus::MaybeProcessed;
                    item.error = Some(UNAVAILABLE.into());
                }
                None => network.push(item),
            }
        }
        if !network.is_empty() {
            let recipes: Vec<_> = network.iter().map(|i| &i.recipe).collect();
            let prices = self.authorize_batch(&recipes, allow_paid_spend_token.as_deref())?;
            for (item, price) in network.into_iter().zip(prices) {
                item.status = QueueStatus::Pending;
                item.estimated_anlas = price;
                item.error = None;
            }
        }
        store::update_queue_items(self.db(), runnable.into_iter().map(|i| &*i))?;
        state.paused = false;
        drop(state);
        self.event_sink().emit_queue(items.clone());
        if items.iter().any(|i| i.status == QueueStatus::Pending) {
            self.queue().start_worker_if_idle(self.clone());
        }
        Ok(items)
    }

    pub fn cancel_queue_item(&self, id: &str) -> StudioResult<Vec<QueueItem>> {
        let mut state = self.queue().state.lock();
        let mut item = self.queue_item(id)?;
        match item.status {
            QueueStatus::Running => {
                state.cancel_requested = Some(id.to_owned());
                item.error = Some("已请求取消；已经发出的请求仍会等待结果并归档。".into());
                store::update_queue_item(self.db(), &item)?;
            }
            QueueStatus::Pending | QueueStatus::Paused => {
                item.status = QueueStatus::Cancelled;
                item.error = None;
                store::update_queue_item(self.db(), &item)?;
            }
            _ => {}
        }
        let items = self.list_queue()?;
        drop(state);
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    pub fn retry_queue_item(
        &self,
        id: &str,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        let state = self.queue().state.lock();
        let mut item = self.queue_item(id)?;
        if matches!(
            item.status,
            QueueStatus::Pending | QueueStatus::Running | QueueStatus::Completed
        ) {
            return Err(StudioError::Validation(
                "Only failed, cancelled, paused, or uncertain items can be retried".into(),
            ));
        }
        match archive_recovery::lookup(self.db(), id)? {
            Some(ArchiveJob::Received { count, .. }) if count > 0 => {
                // Explicit local retry proceeds even if network jobs are paused.
                item.status = QueueStatus::Pending;
            }
            Some(_) => return Err(StudioError::MaybeProcessed(UNAVAILABLE.into())),
            None if !item.archived_image_ids.is_empty() => {
                return Err(StudioError::MaybeProcessed(UNAVAILABLE.into()));
            }
            None => {
                item.estimated_anlas =
                    self.authorize_batch(&[&item.recipe], allow_paid_spend_token.as_deref())?[0];
                item.status = state.initial_status();
            }
        }
        item.error = None;
        store::update_queue_item(self.db(), &item)?;
        let items = self.list_queue()?;
        drop(state);
        self.event_sink().emit_queue(items.clone());
        if item.status == QueueStatus::Pending {
            self.queue().start_worker_if_idle(self.clone());
        }
        Ok(items)
    }

    pub fn remove_queue_item(&self, id: &str) -> StudioResult<Vec<QueueItem>> {
        let mut state = self.queue().state.lock();
        if self.queue_item(id)?.status == QueueStatus::Running {
            return Err(StudioError::Validation(
                "Wait for the running request to settle before removing it".into(),
            ));
        }
        if !store::remove_queue_item(self.db(), id)? {
            return Err(StudioError::Validation(RECEIVED.into()));
        }
        let items = self.list_queue()?;
        state.prune_sweeps(&items);
        drop(state);
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    /// A true value means Retry writes only previously received images locally.
    pub fn queue_item_has_staged_images(&self, id: &str) -> StudioResult<bool> {
        Ok(matches!(
            archive_recovery::lookup(self.db(), id)?,
            Some(ArchiveJob::Received { count, .. }) if count > 0
        ))
    }

    pub fn clear_finished_queue(&self) -> StudioResult<Vec<QueueItem>> {
        let mut state = self.queue().state.lock();
        store::clear_finished_queue_items(self.db())?;
        let items = self.list_queue()?;
        state.prune_sweeps(&items);
        drop(state);
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }
}
