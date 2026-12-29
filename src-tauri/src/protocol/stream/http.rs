use super::{decode_zip_response, MsgpackStreamDecoder, MAX_RESPONSE};
use crate::{
    domain::GeneratedArtifact,
    gateway::{GenerationResponse, PreviewCallback},
    vault::validate_token,
    StudioError, StudioResult,
};
use rand::{distributions::Alphanumeric, Rng};
use reqwest::{Client, StatusCode};
use serde_json::Value;
use std::time::Duration;

#[path = "retouch.rs"]
mod retouch;
#[path = "zip_prefix.rs"]
mod zip_prefix;

const IMAGE_API: &str = "https://image.novelai.net/ai";

pub fn generate_correlation_id() -> String {
    rand::thread_rng()
        .sample_iter(Alphanumeric)
        .take(6)
        .map(char::from)
        .collect()
}

pub async fn send_generate_http(
    client: &Client,
    token: &str,
    request: Value,
    stream_previews: bool,
    on_preview: PreviewCallback,
) -> StudioResult<GeneratedArtifact> {
    GenerationResponse::send(client, token, request, stream_previews, on_preview)
        .await
        .map(|response| response.artifact)
}

fn ambiguous() -> StudioError {
    StudioError::MaybeProcessed("The generation response was interrupted or incomplete".into())
}

#[doc(hidden)]
pub async fn send_generate_http_at(
    root: &str,
    client: &Client,
    token: &str,
    request: Value,
    stream: bool,
    on_preview: PreviewCallback,
) -> StudioResult<GeneratedArtifact> {
    GenerationResponse::send_at(root, client, token, request, stream, on_preview)
        .await
        .map(|response| response.artifact)
}

impl GenerationResponse {
    pub(crate) async fn send(
        client: &Client,
        token: &str,
        request: Value,
        stream: bool,
        on_preview: PreviewCallback,
    ) -> StudioResult<Self> {
        Self::send_at(IMAGE_API, client, token, request, stream, on_preview).await
    }

    #[doc(hidden)]
    pub async fn send_at(
        root: &str,
        client: &Client,
        token: &str,
        request: Value,
        stream: bool,
        on_preview: PreviewCallback,
    ) -> StudioResult<Self> {
        send_response(root, client, token, request, stream, on_preview).await
    }
}

async fn post_image(
    request: reqwest::RequestBuilder,
    token: &str,
    id: &str,
    initiated: i64,
) -> StudioResult<reqwest::Response> {
    request
        .bearer_auth(token)
        .header("x-correlation-id", id)
        .header("x-initiated-at", initiated)
        .timeout(Duration::from_secs(180))
        .send()
        .await
        .map_err(|e| {
            if e.is_connect() || e.is_builder() {
                StudioError::Network
            } else {
                ambiguous()
            }
        })
}

fn check_status(status: StatusCode) -> StudioResult<()> {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(StudioError::Unauthorized),
        StatusCode::PAYMENT_REQUIRED => Err(StudioError::InsufficientAnlas),
        StatusCode::TOO_MANY_REQUESTS => Err(StudioError::RateLimited),
        status if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => Err(
            StudioError::MaybeProcessed(format!("NovelAI returned HTTP {}", status.as_u16())),
        ),
        status if !status.is_success() => Err(StudioError::HttpStatus(status.as_u16())),
        _ => Ok(()),
    }
}

async fn send_response(
    root: &str,
    client: &Client,
    token: &str,
    mut request: Value,
    mut stream: bool,
    on_preview: PreviewCallback,
) -> StudioResult<GenerationResponse> {
    validate_token(token)?;
    let id = generate_correlation_id();
    let initiated = chrono::Utc::now().timestamp_millis();
    let steps = request["parameters"]["steps"].as_u64().unwrap_or(0) as u32;
    loop {
        let parameters = request
            .get_mut("parameters")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| StudioError::Validation("Missing generation parameters".into()))?;
        parameters.shift_remove("stream");
        let route = if stream {
            parameters.insert("stream".into(), "msgpack".into());
            "generate-image-stream"
        } else {
            "generate-image"
        };
        let mut response = post_image(
            client.post(format!("{root}/{route}")).json(&request),
            token,
            &id,
            initiated,
        )
        .await?;
        if stream
            && matches!(
                response.status(),
                StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
            )
        {
            // A missing method/route is the only retry that changes endpoints.
            stream = false;
            continue;
        }
        check_status(response.status())?;
        let mut decoder = MsgpackStreamDecoder::with_total_steps(steps);
        let mut zip = Vec::new();
        let mut interrupted = false;
        loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(_) => {
                    interrupted = true;
                    break;
                }
            };
            if stream {
                decoder.feed(&chunk, &on_preview).map_err(|_| ambiguous())?;
            } else {
                if zip.len().saturating_add(chunk.len()) > MAX_RESPONSE {
                    return Err(ambiguous());
                }
                zip.extend_from_slice(&chunk);
            }
        }
        let images = if stream && !decoder.pending.is_empty() {
            // `feed` already rejected complete invalid frames. Drop only the
            // incomplete tail: final images in this map have passed PNG checks.
            // A short length prefix still has to be a possible bounded length.
            if decoder.pending.len() < 4 && !matches!(decoder.pending[0], 0x80..=0x8f | 0xde | 0xdf)
            {
                let mut prefix = [0; 4];
                prefix[..decoder.pending.len()].copy_from_slice(&decoder.pending);
                if u32::from_be_bytes(prefix) as usize > super::MAX_FRAME {
                    return Err(ambiguous());
                }
            }
            interrupted = true;
            decoder.images.into_values().collect()
        } else if stream {
            decoder.finish().map_err(|_| ambiguous())?
        } else if interrupted {
            zip_prefix::decode_interrupted_zip(&zip).map_err(|_| ambiguous())?
        } else {
            decode_zip_response(&zip).map_err(|_| ambiguous())?
        };
        if images.is_empty() {
            return Err(ambiguous());
        }
        // The queue stages every validated image before settling a count
        // mismatch. An ambiguous error here would instead offer a paid retry.
        return Ok(GenerationResponse {
            artifact: GeneratedArtifact { images },
            interrupted,
        });
    }
}
