use super::{decode_zip_response, MsgpackStreamDecoder, MAX_RESPONSE};
use crate::{
    domain::GeneratedArtifact, gateway::PreviewCallback, vault::validate_token, StudioError,
    StudioResult,
};
use rand::{distributions::Alphanumeric, Rng};
use reqwest::{Client, StatusCode};
use serde_json::Value;
use std::time::Duration;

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
    send_generate_http_at(
        IMAGE_API,
        client,
        token,
        request,
        stream_previews,
        on_preview,
    )
    .await
}

fn ambiguous() -> StudioError {
    StudioError::MaybeProcessed("The generation response was interrupted or incomplete".into())
}

#[doc(hidden)]
pub async fn send_generate_http_at(
    root: &str,
    client: &Client,
    token: &str,
    mut request: Value,
    mut stream: bool,
    on_preview: PreviewCallback,
) -> StudioResult<GeneratedArtifact> {
    validate_token(token)?;
    let id = generate_correlation_id();
    let initiated = chrono::Utc::now().timestamp_millis();
    let steps = request["parameters"]["steps"].as_u64().unwrap_or(0) as u32;
    let expected = request["parameters"]["n_samples"].as_u64();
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
        let mut response = client
            .post(format!("{root}/{route}"))
            .bearer_auth(token)
            .header("x-correlation-id", &id)
            .header("x-initiated-at", initiated)
            .timeout(Duration::from_secs(180))
            .json(&request)
            .send()
            .await
            .map_err(|e| {
                if e.is_connect() || e.is_builder() {
                    StudioError::Network
                } else {
                    ambiguous()
                }
            })?;
        match response.status() {
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED if stream => {
                // A missing method/route is the only retry that changes endpoints.
                stream = false;
                continue;
            }
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(StudioError::Unauthorized)
            }
            StatusCode::PAYMENT_REQUIRED => return Err(StudioError::InsufficientAnlas),
            StatusCode::TOO_MANY_REQUESTS => return Err(StudioError::RateLimited),
            status if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => {
                return Err(StudioError::MaybeProcessed(format!(
                    "NovelAI returned HTTP {}",
                    status.as_u16()
                )));
            }
            status if !status.is_success() => return Err(StudioError::HttpStatus(status.as_u16())),
            _ => (),
        }
        let mut decoder = MsgpackStreamDecoder::with_total_steps(steps);
        let mut zip = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ambiguous())? {
            if stream {
                decoder.feed(&chunk, &on_preview).map_err(|_| ambiguous())?;
            } else {
                if zip.len().saturating_add(chunk.len()) > MAX_RESPONSE {
                    return Err(ambiguous());
                }
                zip.extend_from_slice(&chunk);
            }
        }
        let images = if stream {
            decoder.finish()
        } else {
            decode_zip_response(&zip)
        }
        .map_err(|_| ambiguous())?;
        if expected.is_some_and(|n| n != images.len() as u64) {
            return Err(ambiguous());
        }
        return Ok(GeneratedArtifact { images });
    }
}
