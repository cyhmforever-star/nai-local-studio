//! Embedded generation metadata and reverse import.
mod exif;
mod png_chunks;
mod stealth;

pub use png_chunks::embed_png_text_chunks;
pub(crate) use png_chunks::{first_naidata, png_dimensions, raw_exif_chunk};
pub(crate) use stealth::ensure_stealth_share_safe;
pub use stealth::{embed_stealth_pngcomp, embed_stealth_pnginfo, STEALTH_MAX_PIXELS};

use crate::{StudioError, StudioResult};
use serde_json::Value;
use std::{collections::BTreeMap, io::Read};

pub type RawMetadata = BTreeMap<String, String>;
const MAX_INFLATED: usize = 64 * 1024 * 1024;

fn inflate(reader: impl Read, limit: usize) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut out).ok()?;
    (out.len() <= limit).then_some(out)
}

fn json_metadata(bytes: &[u8]) -> Option<RawMetadata> {
    let Value::Object(mut fields) = serde_json::from_slice(bytes).ok()? else {
        return None;
    };
    // Some UserComment writers place generation settings directly in the IFD.
    if !fields.contains_key("Comment")
        && (fields.contains_key("v4_prompt")
            || fields.contains_key("prompt")
            || fields.contains_key("characterPrompts")
            || fields.contains_key("actual_prompts"))
    {
        let naidata = fields.remove("naidata");
        let mut raw = RawMetadata::from([("Comment".into(), Value::Object(fields).to_string())]);
        if let Some(Value::String(data)) = naidata {
            raw.insert("naidata".into(), data);
        }
        return Some(raw);
    }
    Some(
        fields
            .into_iter()
            .map(|(key, value)| {
                let text = match value {
                    Value::String(text) => text,
                    other => other.to_string(),
                };
                (key, text)
            })
            .collect(),
    )
}

/// PNG text takes precedence, then EXIF, then alpha LSBs. Retain ancillary
/// PNG fields (notably naidata) even when the settings live in another container.
pub fn extract_raw_metadata(bytes: &[u8]) -> StudioResult<RawMetadata> {
    extract_with(bytes, |fields| fields.contains_key("Comment").then_some(()))
        .map(|(fields, ())| fields)
}

pub(crate) fn source_model_hash(source: &str) -> Option<&str> {
    source
        .split_whitespace()
        .last()
        .filter(|hash| hash.len() == 8 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Read Source independently of Comment (which can omit prompts or hold
/// large Vibe vectors). A malformed optional container must not lose a PNG.
pub(crate) fn png_model_hash(bytes: &[u8]) -> Option<String> {
    fn hash(fields: RawMetadata) -> Option<String> {
        source_model_hash(fields.get("Source")?).map(str::to_owned)
    }
    png_chunks::png_source(bytes)
        .as_deref()
        .and_then(source_model_hash)
        .map(str::to_owned)
        .or_else(|| {
            png_chunks::raw_exif_chunk(bytes)?;
            exif::extract(bytes).and_then(hash)
        })
        .or_else(|| stealth::extract(bytes).ok().flatten().and_then(hash))
}

// An editor may have written an unrelated Comment. Only stop at a container
// that the caller can actually use. Defer expensive alpha decoding until last.
fn extract_with<T>(
    bytes: &[u8],
    parse: impl Fn(&RawMetadata) -> Option<T>,
) -> StudioResult<(RawMetadata, T)> {
    let mut fields = png_chunks::png_text_chunks(bytes);
    if let Some(value) = parse(&fields) {
        return Ok((fields, value));
    }
    let mut fallback = |mut inner: RawMetadata| {
        let value = parse(&inner)?;
        if fields.contains_key("naidata") {
            // A share copy replaces the outer bundle, not the embedded
            // settings container. Its intentionally selected Vibes win.
            inner.remove("naidata");
        }
        fields.append(&mut inner);
        Some((std::mem::take(&mut fields), value))
    };
    if let Some(result) = exif::extract(bytes).and_then(&mut fallback) {
        return Ok(result);
    }
    if let Some(result) = stealth::extract(bytes)?.and_then(fallback) {
        return Ok(result);
    }
    Err(StudioError::NoMetadata("No usable Comment".into()))
}
mod prompts;
mod reverse;
pub(crate) use reverse::read_record;
pub use reverse::{model_from_source, reverse_import_from_bytes};
