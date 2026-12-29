//! Serialize updater handoff with all paths that make generation runnable.
use super::{store, GenerationQueue, QueueState};
use crate::{db::StudioDb, StudioCore, StudioError, StudioResult};
use parking_lot::MutexGuard;

impl GenerationQueue {
    /// A version cannot disappear between an enqueue's source check and its
    /// queue insert. Keep the submission lock private to the queue module.
    pub(crate) fn with_submission_lock<T>(
        &self,
        action: impl FnOnce() -> StudioResult<T>,
    ) -> StudioResult<T> {
        let _guard = self.lock_submission()?;
        action()
    }

    pub(super) fn lock_submission(&self) -> StudioResult<MutexGuard<'_, QueueState>> {
        let state = self.state.lock();
        if state.installing_update {
            return Err(StudioError::Validation("正在安装更新，请稍后再试。".into()));
        }
        Ok(state)
    }
}

impl QueueState {
    fn can_install(&self, db: &StudioDb) -> StudioResult<bool> {
        // Pending can precede worker startup; worker ownership can outlive the
        // last Running row (including when a cancellation is still settling).
        Ok(!self.installing_update && !self.worker_active && !store::has_active_items(db)?)
    }
}

impl StudioCore {
    pub(crate) fn can_install_update(&self) -> StudioResult<bool> {
        self.queue().state.lock().can_install(self.db())
    }

    /// The pre-download check is only a hint. Check and reserve atomically here,
    /// then let go of the mutex before calling the OS installer.
    pub(crate) fn reserve_update_install(&self) -> StudioResult<Option<InstallReservation<'_>>> {
        let mut state = self.queue().state.lock();
        if !state.can_install(self.db())? {
            return Ok(None);
        }
        state.installing_update = true;
        Ok(Some(InstallReservation {
            core: self,
            restarting: false,
        }))
    }
}

pub(crate) struct InstallReservation<'a> {
    core: &'a StudioCore,
    restarting: bool,
}

impl InstallReservation<'_> {
    /// Only after a successful install, while submissions and worker startup
    /// are still excluded. Keep them excluded even if exit is asynchronous.
    pub(crate) fn handoff_for_restart(mut self) -> StudioResult<()> {
        self.core.db().retire_for_restart()?;
        self.restarting = true;
        Ok(())
    }
}

impl Drop for InstallReservation<'_> {
    fn drop(&mut self) {
        if !self.restarting {
            self.core.queue().state.lock().installing_update = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        domain::{GenerationRecipe, QueueStatus, XyAxis, XyParameter, XySweepSpec},
        gateway::FakeNovelAiGateway,
        queue::archive_recovery,
        vault::MemoryCredentialVault,
    };
    use std::sync::Arc;

    fn paused_queue() -> StudioCore {
        let core = StudioCore::new(
            StudioDb::in_memory().unwrap(),
            Arc::new(MemoryCredentialVault::default()),
            Arc::new(FakeNovelAiGateway::default()),
        )
        .unwrap();
        core.pause_queue().unwrap();
        let recipe = GenerationRecipe::default();
        let estimate = core.estimate_generation_cost(&recipe, 2).unwrap();
        core.enqueue_generation(recipe, 2, estimate.allow_paid_spend_token)
            .unwrap();
        core
    }

    #[test]
    fn durable_work_and_worker_ownership_independently_veto_installation() {
        let core = paused_queue();
        let mut item = core.list_queue().unwrap().remove(0);
        for status in [QueueStatus::Pending, QueueStatus::Running] {
            item.status = status;
            store::update_queue_item(core.db(), &item).unwrap();
            assert!(!core.can_install_update().unwrap());
            assert!(core.reserve_update_install().unwrap().is_none());
        }
        // A cancelled request or post-spend refresh can still own the worker
        // after the last runnable row disappears.
        item.status = QueueStatus::MaybeProcessed;
        store::update_queue_item(core.db(), &item).unwrap();
        core.queue().state.lock().worker_active = true;
        assert!(!core.can_install_update().unwrap());
        assert!(core.reserve_update_install().unwrap().is_none());
        core.queue().state.lock().worker_active = false;
        assert!(core.can_install_update().unwrap());
        core.db()
            .connection()
            .execute("DROP TABLE queue_items", [])
            .unwrap();
        assert!(core.reserve_update_install().is_err());
    }

    #[test]
    fn reservation_blocks_batches_xy_resume_and_even_local_only_retry() {
        let core = paused_queue();
        let mut staged = core.list_queue().unwrap().remove(0);
        staged.status = QueueStatus::MaybeProcessed;
        store::update_queue_item(core.db(), &staged).unwrap();
        archive_recovery::begin(core.db(), &staged.id, staged.recipe.model).unwrap();
        archive_recovery::stage(core.db(), &staged.id, &[vec![1, 2, 3]]).unwrap();
        let before = core.list_queue().unwrap();
        assert!(core.queue_item_has_staged_images(&staged.id).unwrap());
        let reservation = core.reserve_update_install().unwrap().unwrap();
        assert!(core.reserve_update_install().unwrap().is_none());
        let recipe = GenerationRecipe::default();
        let token = core.estimate_cost(&recipe).unwrap().allow_paid_spend_token;
        let xy = XySweepSpec {
            recipe: recipe.clone(),
            x: XyAxis {
                parameter: XyParameter::Steps,
                values: vec!["23".into()],
            },
            y: None,
        };
        let xy_token = core.estimate_xy_cost(&xy).unwrap().allow_paid_spend_token;
        for result in [
            core.enqueue_generation(recipe.clone(), 1, token.clone()),
            core.enqueue_xy_sweep(xy, xy_token),
            core.resume_queue(token.clone()),
            core.retry_queue_item(&before[1].id, token.clone()),
            core.retry_queue_item(&staged.id, None),
        ] {
            assert!(matches!(result, Err(StudioError::Validation(_))));
        }
        drop(reservation);
        assert_eq!(core.list_queue().unwrap(), before);
        let added = core.enqueue_generation(recipe, 1, token).unwrap();
        assert_eq!(added[0].status, QueueStatus::Paused);
        assert!(!core.queue().state.lock().worker_active);
    }
}
