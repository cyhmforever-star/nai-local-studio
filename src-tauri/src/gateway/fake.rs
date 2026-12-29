use super::{parse_subscription, NovelAiGateway, PreviewCallback};
use crate::{
    domain::{
        AccountState, DenoisingFrame, EncodedVibePayload, GeneratedArtifact, ModelId, TagSuggestion,
    },
    error::{StudioError, StudioResult},
    retouch_tools::{RetouchRequest, RetouchResponse},
};
use async_trait::async_trait;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::VecDeque;

/// Mirrors the non-credential arguments at the gateway boundary.
#[derive(Clone, Debug, PartialEq)]
pub enum GatewayCall {
    FetchAccountState,
    GenerateImage {
        request: Value,
        stream_previews: bool,
    },
    RetouchImage {
        request: RetouchRequest,
    },
    EncodeVibe {
        model: ModelId,
        image_bytes: Vec<u8>,
        information_extracted: f64,
        imported_mask: Option<String>,
    },
    SuggestTags {
        model: ModelId,
        furry_mode: bool,
        query: String,
    },
}

type GenerationFixture = (Vec<DenoisingFrame>, GeneratedArtifact);

/// Explicit fixtures for headless tests. An unset operation is a test error.
/// Optional FIFO queues are consumed ahead of persistent fallback fixtures.
#[derive(Default)]
pub struct FakeNovelAiGateway {
    calls: Mutex<Vec<GatewayCall>>,
    subscription: Mutex<Option<StudioResult<Value>>>,
    subscription_queue: Mutex<VecDeque<StudioResult<Value>>>,
    generation: Mutex<Option<StudioResult<GenerationFixture>>>,
    generation_queue: Mutex<VecDeque<StudioResult<GenerationFixture>>>,
    retouch: Mutex<Option<StudioResult<RetouchResponse>>>,
    retouch_queue: Mutex<VecDeque<StudioResult<RetouchResponse>>>,
    vibe: Mutex<Option<StudioResult<EncodedVibePayload>>>,
    vibe_queue: Mutex<VecDeque<StudioResult<EncodedVibePayload>>>,
    tags: Mutex<Option<StudioResult<Vec<TagSuggestion>>>>,
    tags_queue: Mutex<VecDeque<StudioResult<Vec<TagSuggestion>>>>,
}

impl FakeNovelAiGateway {
    pub fn calls(&self) -> Vec<GatewayCall> {
        self.calls.lock().clone()
    }

    pub fn clear_calls(&self) {
        self.calls.lock().clear();
    }

    pub fn set_subscription(&self, result: StudioResult<Value>) {
        *self.subscription.lock() = Some(result);
    }

    pub fn push_subscription(&self, result: StudioResult<Value>) {
        self.subscription_queue.lock().push_back(result);
    }

    pub fn set_generation(&self, result: StudioResult<GenerationFixture>) {
        *self.generation.lock() = Some(result);
    }

    pub fn push_generation(&self, result: StudioResult<GenerationFixture>) {
        self.generation_queue.lock().push_back(result);
    }

    pub fn set_retouch(&self, result: StudioResult<RetouchResponse>) {
        *self.retouch.lock() = Some(result);
    }

    pub fn push_retouch(&self, result: StudioResult<RetouchResponse>) {
        self.retouch_queue.lock().push_back(result);
    }

    pub fn set_vibe(&self, result: StudioResult<EncodedVibePayload>) {
        *self.vibe.lock() = Some(result);
    }

    pub fn push_vibe(&self, result: StudioResult<EncodedVibePayload>) {
        self.vibe_queue.lock().push_back(result);
    }

    pub fn set_tags(&self, result: StudioResult<Vec<TagSuggestion>>) {
        *self.tags.lock() = Some(result);
    }

    pub fn push_tags(&self, result: StudioResult<Vec<TagSuggestion>>) {
        self.tags_queue.lock().push_back(result);
    }
}

fn next_fixture<T: Clone>(
    queue: &Mutex<VecDeque<StudioResult<T>>>,
    fallback: &Mutex<Option<StudioResult<T>>>,
    name: &'static str,
) -> StudioResult<T> {
    if let Some(queued) = queue.lock().pop_front() {
        return queued;
    }
    fallback
        .lock()
        .clone()
        .ok_or(StudioError::MissingFixture(name))?
}

#[async_trait]
impl NovelAiGateway for FakeNovelAiGateway {
    async fn fetch_account_state(&self, _token: &str) -> StudioResult<AccountState> {
        self.calls.lock().push(GatewayCall::FetchAccountState);
        parse_subscription(&next_fixture(
            &self.subscription_queue,
            &self.subscription,
            "fetch_account_state",
        )?)
    }

    async fn generate_image(
        &self,
        _token: &str,
        request: Value,
        stream_previews: bool,
        on_preview: PreviewCallback,
    ) -> StudioResult<GeneratedArtifact> {
        self.calls.lock().push(GatewayCall::GenerateImage {
            request,
            stream_previews,
        });
        let (frames, artifact) =
            next_fixture(&self.generation_queue, &self.generation, "generate_image")?;
        if stream_previews {
            for frame in frames {
                on_preview(frame);
            }
        }
        Ok(artifact)
    }

    async fn retouch_image(
        &self,
        _token: &str,
        request: RetouchRequest,
    ) -> StudioResult<RetouchResponse> {
        self.calls
            .lock()
            .push(GatewayCall::RetouchImage { request });
        next_fixture(&self.retouch_queue, &self.retouch, "retouch_image")
    }

    async fn encode_vibe(
        &self,
        _token: &str,
        model: ModelId,
        image_bytes: &[u8],
        information_extracted: f64,
        imported_mask: Option<&str>,
    ) -> StudioResult<EncodedVibePayload> {
        self.calls.lock().push(GatewayCall::EncodeVibe {
            model,
            image_bytes: image_bytes.to_vec(),
            information_extracted,
            imported_mask: imported_mask.map(str::to_owned),
        });
        next_fixture(&self.vibe_queue, &self.vibe, "encode_vibe")
    }

    async fn suggest_tags(
        &self,
        _token: &str,
        model: ModelId,
        furry_mode: bool,
        query: &str,
    ) -> StudioResult<Vec<TagSuggestion>> {
        self.calls.lock().push(GatewayCall::SuggestTags {
            model,
            furry_mode,
            query: query.to_owned(),
        });
        next_fixture(&self.tags_queue, &self.tags, "suggest_tags")
    }
}
