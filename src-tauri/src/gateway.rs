//! The sole boundary for NovelAI requests. Tokens are borrowed and never recorded.
mod account;
mod fake;
pub use account::parse_subscription;
pub use fake::{FakeNovelAiGateway, GatewayCall};

use crate::{
    domain::{
        AccountState, DenoisingFrame, EncodedVibePayload, GeneratedArtifact, ModelId, TagSuggestion,
    },
    error::{StudioError, StudioResult},
    retouch_tools::{RetouchRequest, RetouchResponse},
    vault::validate_token,
};
use async_trait::async_trait;
use reqwest::{redirect::Policy, Client, StatusCode};
use serde_json::Value;
use std::{sync::Arc, time::Duration};

pub type PreviewCallback = Arc<dyn Fn(DenoisingFrame) + Send + Sync>;

pub struct GenerationResponse {
    pub artifact: GeneratedArtifact,
    /// HTTP body or generation framing stopped before a clean end.
    pub interrupted: bool,
}

#[async_trait]
pub trait NovelAiGateway: Send + Sync {
    async fn fetch_account_state(&self, token: &str) -> StudioResult<AccountState>;

    // Protocol, Vibe and tag workers implement these operations in their modules.
    // Refuse unsupported operations rather than return synthetic successes.
    async fn generate_image(
        &self,
        _token: &str,
        _request: Value,
        _stream_previews: bool,
        _on_preview: PreviewCallback,
    ) -> StudioResult<GeneratedArtifact> {
        Err(StudioError::NotImplemented("generate_image"))
    }

    async fn generate_image_with_status(
        &self,
        token: &str,
        request: Value,
        stream_previews: bool,
        on_preview: PreviewCallback,
    ) -> StudioResult<GenerationResponse> {
        let artifact = self
            .generate_image(token, request, stream_previews, on_preview)
            .await?;
        Ok(GenerationResponse {
            artifact,
            interrupted: false,
        })
    }

    /// A retouch job has exactly one destination. The selected tool, not a URL
    /// supplied by a WebView or an assistant, determines the route.
    async fn retouch_image(
        &self,
        _token: &str,
        _request: RetouchRequest,
    ) -> StudioResult<RetouchResponse> {
        Err(StudioError::NotImplemented("retouch_image"))
    }

    async fn encode_vibe(
        &self,
        _token: &str,
        _model: ModelId,
        _image_bytes: &[u8],
        _information_extracted: f64,
        _imported_mask: Option<&str>,
    ) -> StudioResult<EncodedVibePayload> {
        Err(StudioError::NotImplemented("encode_vibe"))
    }

    async fn suggest_tags(
        &self,
        _token: &str,
        _model: ModelId,
        _furry_mode: bool,
        _query: &str,
    ) -> StudioResult<Vec<TagSuggestion>> {
        Err(StudioError::NotImplemented("suggest_tags"))
    }
}

pub struct HttpNovelAiGateway {
    client: Client,
}

const SUBSCRIPTION: &str = "https://api.novelai.net/user/subscription";
const IMAGE_SUBSCRIPTION: &str = "https://image.novelai.net/user/subscription";

impl HttpNovelAiGateway {
    pub fn new() -> StudioResult<Self> {
        let client = Client::builder()
            .https_only(true)
            .redirect(Policy::none())
            // Chargeable POSTs must never be replayed by an HTTP client policy.
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| StudioError::Network)?;
        Ok(Self { client })
    }

    async fn subscription(
        &self,
        url: &'static str,
        token: &str,
    ) -> StudioResult<reqwest::Response> {
        self.client
            .get(url)
            .bearer_auth(token)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|_| StudioError::Network)
    }
}

#[async_trait]
impl NovelAiGateway for HttpNovelAiGateway {
    async fn fetch_account_state(&self, token: &str) -> StudioResult<AccountState> {
        validate_token(token)?;
        let mut response = self.subscription(SUBSCRIPTION, token).await?;
        // The primary host has retired some routes. Only retry a missing read-only
        // route on the fixed image API host, never a redirect or an auth failure.
        if matches!(response.status(), StatusCode::NOT_FOUND | StatusCode::GONE) {
            response = self.subscription(IMAGE_SUBSCRIPTION, token).await?;
        }
        match response.status() {
            StatusCode::OK => {
                let body = response
                    .json::<Value>()
                    .await
                    .map_err(|_| StudioError::InvalidSubscription)?;
                parse_subscription(&body)
            }
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(StudioError::Unauthorized),
            status => Err(StudioError::HttpStatus(status.as_u16())),
        }
    }

    async fn generate_image(
        &self,
        token: &str,
        request: Value,
        stream_previews: bool,
        on_preview: PreviewCallback,
    ) -> StudioResult<GeneratedArtifact> {
        self.generate_image_with_status(token, request, stream_previews, on_preview)
            .await
            .map(|response| response.artifact)
    }

    async fn generate_image_with_status(
        &self,
        token: &str,
        request: Value,
        stream_previews: bool,
        on_preview: PreviewCallback,
    ) -> StudioResult<GenerationResponse> {
        GenerationResponse::send(&self.client, token, request, stream_previews, on_preview).await
    }

    async fn retouch_image(
        &self,
        token: &str,
        request: RetouchRequest,
    ) -> StudioResult<RetouchResponse> {
        RetouchResponse::send(&self.client, token, request).await
    }

    async fn encode_vibe(
        &self,
        token: &str,
        model: ModelId,
        image_bytes: &[u8],
        information_extracted: f64,
        imported_mask: Option<&str>,
    ) -> StudioResult<EncodedVibePayload> {
        validate_token(token)?;
        crate::vibe::send_encode_vibe_http(
            &self.client,
            token,
            model,
            image_bytes,
            information_extracted,
            imported_mask,
        )
        .await
    }

    async fn suggest_tags(
        &self,
        token: &str,
        model: ModelId,
        furry_mode: bool,
        query: &str,
    ) -> StudioResult<Vec<TagSuggestion>> {
        validate_token(token)?;
        crate::tags::send_suggest_tags_http(&self.client, token, model, furry_mode, query).await
    }
}
