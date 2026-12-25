//! Embedded generation metadata and reverse import.
mod exif;
mod png_chunks;
mod stealth;

pub use png_chunks::embed_png_text_chunks;
pub(crate) use png_chunks::{first_naidata, png_dimensions, raw_exif_chunk};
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
    let Value::Object(fields) = serde_json::from_slice(bytes).ok()? else {
        return None;
    };
    // Some UserComment writers place generation settings directly in the IFD.
    if !fields.contains_key("Comment")
        && (fields.contains_key("v4_prompt")
            || fields.contains_key("prompt")
            || fields.contains_key("characterPrompts")
            || fields.contains_key("actual_prompts"))
    {
        return Some(RawMetadata::from([(
            "Comment".into(),
            Value::Object(fields).to_string(),
        )]));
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
    let mut fields = png_chunks::png_text_chunks(bytes);
    if fields.contains_key("Comment") {
        return Ok(fields);
    }
    let comment = |fields: &RawMetadata| fields.contains_key("Comment");
    let fallback = match exif::extract(bytes).filter(comment) {
        Some(fields) => fields,
        None => stealth::extract(bytes)?
            .filter(comment)
            .ok_or_else(|| StudioError::NoMetadata("Missing Comment".into()))?,
    };
    fields.extend(fallback);
    Ok(fields)
}
mod prompts;
mod reverse;
pub(crate) use reverse::read_record;
pub use reverse::{model_from_source, reverse_import_from_bytes};
