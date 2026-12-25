use crate::domain::{AccountState, ArchivedImage, CostEstimate, DenoisingFrame, QueueItem};
use parking_lot::Mutex;

/// Decoupled event sink for StudioCore notifications.
/// Desktop builds adapt this to Tauri `AppHandle::emit`, while headless tests
/// inspect recorded events via `RecordingEventSink`.
pub trait StudioEventSink: Send + Sync {
    fn emit_account(&self, account: Option<AccountState>);
    fn emit_denoising_frame(&self, frame: DenoisingFrame);
    fn emit_queue(&self, items: Vec<QueueItem>);
    fn emit_guardrail(&self, estimate: CostEstimate);
    fn emit_archive_indexed(&self, image: ArchivedImage);
}

#[derive(Default)]
pub struct NoopEventSink;

impl StudioEventSink for NoopEventSink {
    fn emit_account(&self, _account: Option<AccountState>) {}
    fn emit_denoising_frame(&self, _frame: DenoisingFrame) {}
    fn emit_queue(&self, _items: Vec<QueueItem>) {}
    fn emit_guardrail(&self, _estimate: CostEstimate) {}
    fn emit_archive_indexed(&self, _image: ArchivedImage) {}
}

#[derive(Default)]
struct RecordedEvents {
    accounts: Vec<Option<AccountState>>,
    denoising_frames: Vec<DenoisingFrame>,
    queue_updates: Vec<Vec<QueueItem>>,
    guardrails: Vec<CostEstimate>,
    archived_images: Vec<ArchivedImage>,
}

/// Thread-safe in-memory event sink for headless Rust integration tests.
#[derive(Default)]
pub struct RecordingEventSink {
    events: Mutex<RecordedEvents>,
}

impl RecordingEventSink {
    pub fn accounts(&self) -> Vec<Option<AccountState>> {
        self.events.lock().accounts.clone()
    }

    pub fn denoising_frames(&self) -> Vec<DenoisingFrame> {
        self.events.lock().denoising_frames.clone()
    }

    pub fn queue_updates(&self) -> Vec<Vec<QueueItem>> {
        self.events.lock().queue_updates.clone()
    }

    pub fn guardrails(&self) -> Vec<CostEstimate> {
        self.events.lock().guardrails.clone()
    }

    pub fn archived_images(&self) -> Vec<ArchivedImage> {
        self.events.lock().archived_images.clone()
    }

    pub fn clear(&self) {
        *self.events.lock() = RecordedEvents::default();
    }
}

impl StudioEventSink for RecordingEventSink {
    fn emit_account(&self, account: Option<AccountState>) {
        self.events.lock().accounts.push(account);
    }

    fn emit_denoising_frame(&self, frame: DenoisingFrame) {
        self.events.lock().denoising_frames.push(frame);
    }

    fn emit_queue(&self, items: Vec<QueueItem>) {
        self.events.lock().queue_updates.push(items);
    }

    fn emit_guardrail(&self, estimate: CostEstimate) {
        self.events.lock().guardrails.push(estimate);
    }

    fn emit_archive_indexed(&self, image: ArchivedImage) {
        self.events.lock().archived_images.push(image);
    }
}
