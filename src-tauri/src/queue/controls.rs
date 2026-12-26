//! Queue commands serialize read/modify/write with worker claims. No lock is
//! held over network I/O, and a running request stays non-removable until settled.
use super::{store, sweeps, GenerationQueue};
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
        if !runnable.is_empty() {
            let mut generation = Vec::new();
            for item in &mut runnable {
                item.status = QueueStatus::Pending;
                item.error = None;
                if !sweeps::has_archived_cell(item) {
                    generation.push(item);
                }
            }
            if !generation.is_empty() {
                let recipes: Vec<_> = generation.iter().map(|i| &i.recipe).collect();
                let prices = self.authorize_batch(&recipes, allow_paid_spend_token.as_deref())?;
                for (item, price) in generation.into_iter().zip(prices) {
                    item.estimated_anlas = price;
                }
            }
            store::update_queue_items(self.db(), runnable.into_iter().map(|i| &*i))?;
        }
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
        if !sweeps::has_archived_cell(&item) {
            item.estimated_anlas =
                self.authorize_batch(&[&item.recipe], allow_paid_spend_token.as_deref())?[0];
        }
        item.status = state.initial_status();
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
        let state = self.queue().state.lock();
        if self.queue_item(id)?.status == QueueStatus::Running {
            return Err(StudioError::Validation(
                "Wait for the running request to settle before removing it".into(),
            ));
        }
        store::remove_queue_item(self.db(), id)?;
        let items = self.list_queue()?;
        drop(state);
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    pub fn clear_finished_queue(&self) -> StudioResult<Vec<QueueItem>> {
        let state = self.queue().state.lock();
        store::clear_finished_queue_items(self.db())?;
        let items = self.list_queue()?;
        drop(state);
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }
}
