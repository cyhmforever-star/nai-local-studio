//! All retouch endpoints are single, non-streaming operations. Prefer an
//! intact ZIP directory, preserve verified siblings of a corrupt entry, and
//! never infer a background-removal variant from its sequence number.
use super::{
    super::{read_zip_png, MAX_FRAME, MAX_IMAGES, MAX_RESPONSE},
    ambiguous, check_status, generate_correlation_id, post_image, zip_prefix, IMAGE_API,
};
use crate::{
    domain::GeneratedArtifact,
    imaging::MAX_PIXELS,
    retouch_tools::{RetouchEndpoint, RetouchRequest, RetouchResponse},
    vault::validate_token,
    StudioResult,
};
use reqwest::{header::ACCEPT, Client};
use std::io::Cursor;
use zip::ZipArchive;

impl RetouchResponse {
    pub(crate) async fn send(
        client: &Client,
        token: &str,
        request: RetouchRequest,
    ) -> StudioResult<Self> {
        Self::send_at(IMAGE_API, client, token, request).await
    }

    async fn send_at(
        root: &str,
        client: &Client,
        token: &str,
        request: RetouchRequest,
    ) -> StudioResult<Self> {
        validate_token(token)?;
        let route = request.endpoint.route();
        let mut response = post_image(
            client
                .post(format!("{root}/{route}"))
                .header(ACCEPT, "application/zip")
                .json(&request.body),
            token,
            &generate_correlation_id(),
            chrono::Utc::now().timestamp_millis(),
        )
        .await?;
        check_status(response.status())?;
        let mut raw = Vec::new();
        let interrupted = loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    let space = MAX_RESPONSE - raw.len();
                    raw.extend_from_slice(&chunk[..space.min(chunk.len())]);
                    if chunk.len() > space {
                        break true;
                    }
                }
                Ok(None) => break false,
                Err(_) => break true,
            }
        };
        decode(
            &raw,
            request.endpoint == RetouchEndpoint::Upscale,
            interrupted,
        )
    }

    fn push(&mut self, name: &str, bytes: Vec<u8>) {
        let role = name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let role = match role.as_str() {
            "masked.png" => "原图抠像".into(),
            "mask.png" => "蒙版".into(),
            "generated.png" => "生成补全".into(),
            "blend.png" | "blended.png" => "融合".into(),
            "image.png" => "成图".into(),
            "draft.png" => "草稿".into(),
            _ => format!("结果 {}", self.roles.len() + 1),
        };
        self.roles.push(role);
        self.artifact.images.push(bytes);
    }
}

fn decode(raw: &[u8], upscale: bool, interrupted: bool) -> StudioResult<RetouchResponse> {
    if raw.len() > MAX_RESPONSE {
        return Err(ambiguous());
    }
    let mut result = RetouchResponse {
        roles: vec![],
        artifact: GeneratedArtifact { images: vec![] },
        interrupted,
    };
    // Enforce a compressed-file bound and a separate decoded-pixel bound.
    // The upscaler may return a much larger image than the input budget.
    let (max_entry, max_output) = if upscale {
        (MAX_RESPONSE, MAX_PIXELS as usize * 16 * 4)
    } else {
        (MAX_FRAME, MAX_FRAME)
    };
    match ZipArchive::new(Cursor::new(raw)) {
        Ok(mut archive) => {
            let mut remaining = MAX_RESPONSE;
            let mut entries = 0;
            for index in 0..archive.len() {
                let Ok(mut entry) = archive.by_index(index) else {
                    result.interrupted = true;
                    continue;
                };
                if !entry.is_file() || !entry.name().to_ascii_lowercase().ends_with(".png") {
                    continue;
                }
                entries += 1;
                if entries > MAX_IMAGES {
                    result.interrupted = true;
                    break;
                }
                let limit = remaining.min(max_entry);
                if entry.size() > limit as u64 {
                    // No bytes were decoded. A bogus size in one directory
                    // entry must not exhaust the budget for later siblings.
                    result.interrupted = true;
                    continue;
                }
                let bytes = read_zip_png(&mut entry, limit, max_output);
                remaining -= entry.size() as usize;
                match bytes {
                    Ok(bytes) => result.push(entry.name(), bytes),
                    Err(_) => result.interrupted = true,
                }
            }
        }
        Err(_) => {
            result.interrupted = true;
            // A malformed tail must not drop earlier verified, billable PNGs.
            // The visitor stops at the first incomplete or untrusted entry.
            let _ = zip_prefix::visit_pngs(raw, max_entry, max_output, |name, image| {
                result.push(name, image);
            });
        }
    }
    if result.artifact.images.is_empty() {
        Err(ambiguous())
    } else {
        Ok(result)
    }
}

#[cfg(test)]
#[path = "retouch_tests.rs"]
mod tests;
