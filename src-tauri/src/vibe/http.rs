use super::{check_settings, decode_base64, invalid, params_sha256};
use crate::{
    domain::{EncodedVibePayload, ModelId},
    vault::validate_token,
    StudioError, StudioResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{
    multipart::{Form, Part},
    Client, StatusCode,
};
use serde_json::json;
use std::time::Duration;

const ENCODE_URL: &str = "https://image.novelai.net/ai/encode-vibe";
const MAX_VECTOR_BYTES: usize = 64 * 1024 * 1024;

fn blob(data: Vec<u8>, mime: &str) -> StudioResult<Part> {
    Part::bytes(data)
        .file_name("blob")
        .mime_str(mime)
        .map_err(|_| invalid("Invalid Vibe part type"))
}

fn form(model: ModelId, image: &[u8], info: f64, mask: Option<&str>) -> StudioResult<Form> {
    check_settings(model, info, 0.0)?;
    let mut form = Form::new().part("image", blob(image.to_vec(), "image/png")?);
    let mut request = json!({
        "image": "image",
        "information_extracted": if info == 1.0 { json!(1) } else { json!(info) },
    });
    if let Some(mask) = mask {
        let bytes = decode_base64(mask)?;
        let field = if mask.is_empty() {
            ""
        } else if bytes == image {
            "image"
        } else {
            form = form.part("mask", blob(bytes, "image/png")?);
            "mask"
        };
        request["mask"] = json!(field);
    }
    request["model"] = json!(model);
    Ok(form.part(
        "request",
        blob(request.to_string().into_bytes(), "application/json")?,
    ))
}

fn uncertain() -> StudioError {
    StudioError::MaybeProcessed("Vibe encoding request may have been billed".into())
}

/// HTTP adapter for NovelAiGateway::encode_vibe. A paid POST is never retried
/// here, and neither a remote error body nor request details enter IPC errors.
pub async fn send_encode_vibe_http(
    client: &Client,
    token: &str,
    model: ModelId,
    image_bytes: &[u8],
    information_extracted: f64,
    imported_mask: Option<&str>,
) -> StudioResult<EncodedVibePayload> {
    validate_token(token)?;
    check_settings(model, information_extracted, 0.0)?;
    // Check the entire image before incurring a charge for a truncated upload.
    image::load_from_memory(image_bytes).map_err(|_| invalid("Damaged Vibe image"))?;
    let parts = form(model, image_bytes, information_extracted, imported_mask)?;
    let mut response = client
        .post(ENCODE_URL)
        .bearer_auth(token)
        .timeout(Duration::from_secs(120))
        .multipart(parts)
        .send()
        .await
        .map_err(|err| {
            if err.is_connect() {
                StudioError::Network
            } else {
                uncertain()
            }
        })?;
    match response.status() {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(StudioError::Unauthorized),
        StatusCode::PAYMENT_REQUIRED => return Err(StudioError::InsufficientAnlas),
        StatusCode::TOO_MANY_REQUESTS => return Err(StudioError::RateLimited),
        status if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT => {
            return Err(uncertain())
        }
        status if !status.is_success() => return Err(StudioError::HttpStatus(status.as_u16())),
        _ => {}
    }
    let mut vector = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| uncertain())? {
        if chunk.len() > MAX_VECTOR_BYTES - vector.len() {
            return Err(uncertain());
        }
        vector.extend_from_slice(&chunk);
    }
    if vector.is_empty() {
        return Err(uncertain());
    }
    Ok(EncodedVibePayload {
        model,
        params_sha256: params_sha256(information_extracted, imported_mask),
        encoding: STANDARD.encode(vector),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;

    #[tokio::test]
    async fn multipart_has_exact_json_order_and_only_distinct_blob_parts() {
        for (mask, json_mask, extra) in [
            (None, "", false),
            (Some(""), r#""mask":"","#, false),
            (Some("YQ=="), r#""mask":"image","#, false),
            (Some("Yg=="), r#""mask":"mask","#, true),
        ] {
            let parts = form(ModelId::V45Curated, b"a", 1.0, mask).unwrap();
            let mut bytes = Vec::new();
            let mut stream = parts.into_stream();
            while let Some(part) = stream.next().await {
                bytes.extend(part.unwrap());
            }
            let body = String::from_utf8(bytes).unwrap();
            assert_eq!(
                body.matches("filename=\"blob\"").count(),
                if extra { 3 } else { 2 }
            );
            assert_eq!(body.matches("image/png").count(), if extra { 2 } else { 1 });
            assert_eq!(body.contains("name=\"mask\""), extra);
            assert!(body.find("name=\"image\"").unwrap() < body.find("name=\"request\"").unwrap());
            assert!(body.contains("application/json"));
            assert!(body.contains(&format!(
                r#"{{"image":"image","information_extracted":1,{json_mask}"model":"nai-diffusion-4-5-curated"}}"#
            )));
        }
    }
}
