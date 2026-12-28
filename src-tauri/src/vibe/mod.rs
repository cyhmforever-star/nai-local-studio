//! Persistent V4.5 vector cache and interoperable NovelAI Vibe files.
mod cache;
mod files;
mod http;

pub use cache::{
    count_uncached_vibes, encode_or_get_cached_vibe, is_vibe_cached, params_key, params_sha256,
    VibeCache,
};
pub(crate) use cache::{matching_encoding, reserve_legacy_ambiguous};
pub(crate) use files::{
    attach_cached_vibe_encodings, decode_naidata, is_vector_only_naidata, portable_vibe,
};
pub use files::{
    embed_naidata, encoding_vibe, export_naiv4vibe, export_naiv4vibebundle, extract_naidata,
    image_vibe, import_naiv4vibe, import_naiv4vibebundle, import_vibes,
};
pub use http::send_encode_vibe_http;

use crate::{domain::ModelId, StudioError, StudioResult};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};

fn invalid(message: &str) -> StudioError {
    StudioError::Validation(message.into())
}

fn check_settings(model: ModelId, info: f64, strength: f64) -> StudioResult<()> {
    if model.is_v5() {
        return Err(invalid("Vibes require a V4.5 model"));
    }
    if !(0.01..=1.0).contains(&info) || !strength.is_finite() {
        return Err(invalid("Invalid Vibe information extracted or strength"));
    }
    Ok(())
}

pub(crate) fn base64_payload(value: &str) -> std::borrow::Cow<'_, str> {
    let value = value
        .strip_prefix("data:")
        .and_then(|s| s.split_once(";base64,"))
        .map_or(value, |(_, data)| data);
    if value.bytes().any(|b| b.is_ascii_whitespace()) {
        std::borrow::Cow::Owned(value.split_ascii_whitespace().collect())
    } else {
        std::borrow::Cow::Borrowed(value)
    }
}

fn decode_base64(value: &str) -> StudioResult<Vec<u8>> {
    STANDARD
        .decode(base64_payload(value).as_bytes())
        .map_err(|_| invalid("Invalid Vibe base64 data"))
}

pub fn image_sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn default_information_extracted(model: ModelId) -> f64 {
    if model == ModelId::V45Full {
        0.7
    } else {
        1.0
    }
}

pub fn normalize_vibe_strengths(strengths: &[f64], normalize: bool) -> Vec<f64> {
    if normalize && strengths.len() >= 2 {
        let total: f64 = strengths.iter().map(|s| s.abs()).sum();
        if total > 1.0 {
            return strengths.iter().map(|s| s / total).collect();
        }
    }
    strengths.to_vec()
}
