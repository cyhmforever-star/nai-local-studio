use super::{parse_subscription, NovelAiGateway, PreviewCallback};
use crate::{
    domain::{
        AccountState, DenoisingFrame, EncodedVibePayload, GeneratedArtifact, ModelId, TagSuggestion,
    },
    error::{StudioError, StudioResult},
};
use async_trait::async_trait;
use parking_lot::Mutex;
use serde_json::Value;

/// Mirrors the non-credential arguments at the gateway boundary.
#[derive(Clone, Debug, PartialEq)]
pub enum GatewayCall {
    FetchAccountState,
    GenerateImage {
        request: Value,
        stream_previews: bool,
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
#[derive(Default)]
pub struct FakeNovelAiGateway {
    calls: Mutex<Vec<GatewayCall>>,
    subscription: Mutex<Option<StudioResult<Value>>>,
    generation: Mutex<Option<StudioResult<GenerationFixture>>>,
    vibe: Mutex<Option<StudioResult<EncodedVibePayload>>>,
    tags: Mutex<Option<StudioResult<Vec<TagSuggestion>>>>,
}

impl FakeNovelAiGateway {
    pub fn calls(&self) -> Vec<GatewayCall> {
        self.calls.lock().clone()
    }

    pub fn set_subscription(&self, result: StudioResult<Value>) {
        *self.subscription.lock() = Some(result);
    }

    pub fn set_generation(&self, result: StudioResult<GenerationFixture>) {
        *self.generation.lock() = Some(result);
    }

    pub fn set_vibe(&self, result: StudioResult<EncodedVibePayload>) {
        *self.vibe.lock() = Some(result);
    }

    pub fn set_tags(&self, result: StudioResult<Vec<TagSuggestion>>) {
        *self.tags.lock() = Some(result);
    }
}

fn fixture<T: Clone>(
    source: &Mutex<Option<StudioResult<T>>>,
    name: &'static str,
) -> StudioResult<T> {
    source
        .lock()
        .clone()
        .ok_or(StudioError::MissingFixture(name))?
}

#[async_trait]
impl NovelAiGateway for FakeNovelAiGateway {
    async fn fetch_account_state(&self, _token: &str) -> StudioResult<AccountState> {
        self.calls.lock().push(GatewayCall::FetchAccountState);
        parse_subscription(&fixture(&self.subscription, "fetch_account_state")?)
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
        let (frames, artifact) = fixture(&self.generation, "generate_image")?;
        if stream_previews {
            for frame in frames {
                on_preview(frame);
            }
        }
        Ok(artifact)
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
        fixture(&self.vibe, "encode_vibe")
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
        fixture(&self.tags, "suggest_tags")
    }
}
