use crate::{
    domain::{ModelId, TagSuggestion},
    error::{StudioError, StudioResult},
    vault::validate_token,
};
use reqwest::{Client, StatusCode};
use serde_json::Value;
use std::{fmt::Write, time::Duration};

const ENDPOINT: &str = "https://image.novelai.net/ai/generate-image/suggest-tags";

/// (request model, plain prompt, optional lexicon). Language is a separate URL
/// parameter computed from the original input, never part of the prompt.
pub fn build_suggest_tags_query(
    model: ModelId,
    furry_mode: bool,
    raw_query: &str,
) -> Option<(String, String, Option<&'static str>)> {
    // The reference pattern removes these pairs. Also strip standalone prompt braces.
    let cleaned = raw_query
        .replace("/]", "")
        .replace("[]", "")
        .replace("{]", "")
        .replace("}]", "")
        .replace(['{', '}'], "");
    let prompt = cleaned.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if prompt.is_empty() {
        return None;
    }
    let (model, lexicon) = if model.is_v5() {
        (
            model.as_str(),
            Some(if furry_mode { "furryv5" } else { "animev5" }),
        )
    } else if furry_mode {
        ("nai-diffusion-furry-3", None)
    } else {
        (model.as_str(), None)
    };
    Some((model.into(), prompt.into(), lexicon))
}

pub fn is_cjk_tag_query(text: &str) -> bool {
    let mut total = 0_u64;
    let mut cjk = 0_u64;
    for unit in text.encode_utf16() {
        total += 1;
        if matches!(
            unit,
            0x3000..=0x30ff
                | 0x3400..=0x4dbf
                | 0x4e00..=0x9fff
                | 0xf900..=0xfaff
                | 0xff00..=0xff9f
        ) {
            cjk += 1;
        }
    }
    cjk * 10 > total * 3
}

/// Match encodeURIComponent (spaces are %20, not form-encoded '+').
pub fn build_suggest_tags_url(model: ModelId, furry_mode: bool, raw_query: &str) -> Option<String> {
    build_suggest_tags_url_for(ENDPOINT, model, furry_mode, raw_query)
}

fn build_suggest_tags_url_for(
    endpoint: &str,
    model: ModelId,
    furry_mode: bool,
    raw_query: &str,
) -> Option<String> {
    let (model, prompt, lexicon) = build_suggest_tags_query(model, furry_mode, raw_query)?;
    let mut url = format!("{endpoint}?model={model}&prompt=");
    for byte in prompt.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            url.push(byte as char);
        } else {
            write!(url, "%{byte:02X}").expect("writing to String");
        }
    }
    if let Some(kind) = lexicon {
        url.push_str("&type=");
        url.push_str(kind);
    }
    if is_cjk_tag_query(raw_query) {
        url.push_str("&lang=jp");
    }
    Some(url)
}

fn invalid_response() -> StudioError {
    StudioError::Protocol("Invalid tag suggestions".into())
}

pub fn parse_suggest_tags_response(body: &Value) -> StudioResult<Vec<TagSuggestion>> {
    let japanese = body.is_array();
    let (rows, tag_key, count_key) = if japanese {
        (body, "en_tag", "power")
    } else {
        (&body["tags"], "tag", "count")
    };
    let rows = rows.as_array().ok_or_else(invalid_response)?;
    let mut results = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        let text = |key: &str| {
            row[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid_response)
        };
        let tag = text(tag_key)?.to_owned();
        let count = row[count_key]
            .as_u64()
            .or_else(|| {
                row[count_key]
                    .as_f64()
                    .filter(|&n| n >= 0.0 && n < u64::MAX as f64)
                    .map(|n| n.round() as u64)
            })
            .ok_or_else(invalid_response)?;
        let aliases = if japanese {
            vec![text("jp_tag")?.to_owned()]
        } else {
            Vec::new()
        };
        // Some lexicons only provide their result order. Use reciprocal rank
        // in that case, so their leading suggestions can still surface locally.
        let confidence = match row.get("confidence") {
            None | Some(Value::Null) => 1.0 / (1.0 + index as f64),
            Some(n) => n.as_f64().ok_or_else(invalid_response)?,
        };
        results.push(TagSuggestion {
            tag,
            aliases,
            count,
            confidence,
        });
    }
    Ok(results)
}

/// HTTP adapter for HttpNovelAiGateway. Never return remote text, request URLs
/// or authorization headers through the IPC error channel.
pub async fn send_suggest_tags_http(
    client: &Client,
    token: &str,
    model: ModelId,
    furry_mode: bool,
    query: &str,
) -> StudioResult<Vec<TagSuggestion>> {
    send_suggest_tags_http_with_endpoint(client, ENDPOINT, token, model, furry_mode, query).await
}

pub async fn send_suggest_tags_http_with_endpoint(
    client: &Client,
    endpoint: &str,
    token: &str,
    model: ModelId,
    furry_mode: bool,
    query: &str,
) -> StudioResult<Vec<TagSuggestion>> {
    let Some(url) = build_suggest_tags_url_for(endpoint, model, furry_mode, query) else {
        return Ok(Vec::new());
    };
    validate_token(token)?;
    let mut response = client
        .get(url)
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| StudioError::Network)?;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(StudioError::Unauthorized),
        StatusCode::TOO_MANY_REQUESTS => return Err(StudioError::RateLimited),
        StatusCode::PAYMENT_REQUIRED => return Err(StudioError::InsufficientAnlas),
        status => return Err(StudioError::HttpStatus(status.as_u16())),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| StudioError::Network)? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err(invalid_response());
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = serde_json::from_slice(&bytes).map_err(|_| invalid_response())?;
    parse_suggest_tags_response(&body)
}
