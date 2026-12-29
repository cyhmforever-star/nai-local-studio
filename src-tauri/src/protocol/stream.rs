//! Offline codecs shared by the real transport and deterministic gateway fixtures.
mod http;
pub use http::{generate_correlation_id, send_generate_http, send_generate_http_at};

use crate::{domain::DenoisingFrame, gateway::PreviewCallback, StudioError, StudioResult};
use base64::{engine::general_purpose::STANDARD, Engine};
use rmpv::{decode::read_value_ref_with_max_depth, ValueRef};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    io::{Cursor, ErrorKind, Read},
};

const MAX_FRAME: usize = 64 * 1024 * 1024;
const MAX_RESPONSE: usize = 128 * 1024 * 1024;
const MAX_IMAGES: usize = 8;
const PNG_HEADER: &[u8] = b"\x89PNG\r\n\x1a\n";

fn protocol(reason: &str) -> StudioError {
    StudioError::Protocol(reason.to_owned())
}

/// Check the compressed pixels, chunk CRCs and IEND without re-encoding metadata.
fn verify_png(data: &[u8]) -> StudioResult<()> {
    verify_png_with_limit(data, MAX_FRAME)
}

fn verify_png_with_limit(data: &[u8], max_output: usize) -> StudioResult<()> {
    if !data.starts_with(PNG_HEADER) {
        return Err(protocol("Expected a PNG image"));
    }
    let invalid = |_| protocol("Damaged or incomplete PNG");
    let mut options = png::DecodeOptions::default();
    options.set_skip_ancillary_crc_failures(false);
    options.set_ignore_checksums(false);
    options.set_ignore_text_chunk(true);
    options.set_ignore_iccp_chunk(true);
    let mut decoder = png::Decoder::new_with_options(Cursor::new(data), options);
    decoder.set_limits(png::Limits { bytes: MAX_FRAME });
    let mut reader = decoder.read_info().map_err(invalid)?;
    let (w, h) = reader.info().size();
    // A packed 1-bit mask can fit the byte budget while expanding far past
    // the archive and editor's RGBA budget. Bound both forms before decoding.
    if w.max(h) > 65_536
        || u64::from(w) * u64::from(h) > max_output as u64 / 4
        || reader
            .output_buffer_size()
            .is_none_or(|size| size > max_output)
    {
        return Err(protocol("Oversized PNG"));
    }
    while reader.next_row().map_err(invalid)?.is_some() {}
    reader.finish().map_err(invalid)
}

fn read_zip_png(
    entry: &mut zip::read::ZipFile<'_, impl Read>,
    encoded_limit: usize,
    decoded_limit: usize,
) -> StudioResult<Vec<u8>> {
    if entry.size() > encoded_limit as u64 {
        return Err(protocol("Oversized image in ZIP"));
    }
    let size = entry.size();
    let mut png = Vec::new();
    entry
        .take(size + 1)
        .read_to_end(&mut png)
        .map_err(|_| protocol("Damaged generation ZIP entry"))?;
    if png.len() as u64 != size {
        return Err(protocol("Incorrect ZIP image size"));
    }
    verify_png_with_limit(&png, decoded_limit)?;
    Ok(png)
}

pub fn decode_zip_response(zip_bytes: &[u8]) -> StudioResult<Vec<Vec<u8>>> {
    if zip_bytes.len() > MAX_RESPONSE {
        return Err(protocol("Oversized ZIP response"));
    }
    let invalid = |_| protocol("Invalid generation ZIP");
    let mut zip = zip::ZipArchive::new(Cursor::new(zip_bytes)).map_err(invalid)?;
    let mut images = Vec::new();
    let mut remaining = MAX_RESPONSE;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(invalid)?;
        if !entry.is_file() || !entry.name().to_ascii_lowercase().ends_with(".png") {
            continue;
        }
        let limit = remaining.min(MAX_FRAME);
        if images.len() >= MAX_IMAGES {
            return Err(protocol("Too many or oversized images in ZIP"));
        }
        let png = read_zip_png(&mut entry, limit, MAX_FRAME)?;
        remaining -= png.len();
        images.push(png);
    }
    if images.is_empty() {
        return Err(protocol("Generation ZIP contains no PNG"));
    }
    Ok(images)
}

/// Bytes are borrowed until the entire map is available. In particular, a short
/// chunk in the middle of a binary value does not copy the partial image.
fn next_frame(data: &[u8]) -> StudioResult<Option<(ValueRef<'_>, usize)>> {
    let Some(&first) = data.first() else {
        return Ok(None);
    };
    // A valid bounded big-endian length cannot start with any MessagePack map marker.
    let prefixed = !matches!(first, 0x80..=0x8f | 0xde | 0xdf);
    let mut bytes = data;
    if prefixed {
        let Some(prefix) = data.first_chunk::<4>() else {
            return Ok(None);
        };
        let length = u32::from_be_bytes(*prefix) as usize;
        if !(1..=MAX_FRAME).contains(&length) {
            return Err(protocol("Invalid MessagePack frame length"));
        }
        let Some(payload) = data.get(4..4 + length) else {
            return Ok(None);
        };
        bytes = payload;
    }
    let initial = bytes.len();
    match read_value_ref_with_max_depth(&mut bytes, 32) {
        Ok(frame @ ValueRef::Map(_)) => {
            let consumed = initial - bytes.len();
            if consumed > MAX_FRAME || (prefixed && !bytes.is_empty()) {
                return Err(protocol("Incorrect MessagePack frame length"));
            }
            Ok(Some((frame, consumed + if prefixed { 4 } else { 0 })))
        }
        Err(e) if !prefixed && e.kind() == ErrorKind::UnexpectedEof && data.len() < MAX_FRAME => {
            Ok(None)
        }
        _ => Err(protocol("Invalid MessagePack frame")),
    }
}

fn string<'a>(value: &'a ValueRef<'_>) -> Option<&'a str> {
    if let ValueRef::String(s) = value {
        s.as_str()
    } else {
        None
    }
}

fn image_data<'a>(value: &'a ValueRef<'_>) -> StudioResult<Cow<'a, [u8]>> {
    match value {
        ValueRef::Binary(data) => Ok(Cow::Borrowed(*data)),
        ValueRef::String(s) => {
            let encoded = s.as_str().ok_or_else(|| protocol("Invalid image string"))?;
            let encoded = encoded
                .split_once(";base64,")
                .map_or(encoded, |(_, data)| data);
            STANDARD
                .decode(encoded)
                .map(Cow::Owned)
                .map_err(|_| protocol("Invalid base64 frame image"))
        }
        ValueRef::Array(values) => values
            .iter()
            .map(|v| {
                v.as_u64()
                    .and_then(|n| u8::try_from(n).ok())
                    .ok_or_else(|| protocol("Invalid image byte"))
            })
            .collect::<StudioResult<Vec<_>>>()
            .map(Cow::Owned),
        _ => Err(protocol("Invalid frame image")),
    }
}

#[derive(Default)]
pub struct MsgpackStreamDecoder {
    pending: Vec<u8>,
    total_steps: u32,
    images: BTreeMap<u32, Vec<u8>>,
    image_bytes: usize,
}

impl MsgpackStreamDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Native intermediate frames can omit the total. Use the effective wire steps in that case.
    pub fn with_total_steps(total_steps: u32) -> Self {
        Self {
            total_steps,
            ..Self::default()
        }
    }

    pub fn feed(&mut self, chunk: &[u8], on_preview: &PreviewCallback) -> StudioResult<()> {
        if self.pending.len().saturating_add(chunk.len()) > MAX_RESPONSE {
            return Err(protocol("Oversized stream buffer"));
        }
        self.pending.extend_from_slice(chunk);
        let mut offset = 0;
        while let Some((frame, used)) = next_frame(&self.pending[offset..])? {
            if let Some((index, png)) = decode_event(frame, self.total_steps, on_preview)? {
                self.image_bytes += png.len();
                if self.image_bytes > MAX_RESPONSE || self.images.len() >= MAX_IMAGES {
                    return Err(protocol("Too many or oversized final images"));
                }
                let index = index.unwrap_or(self.images.len() as u32);
                if self.images.insert(index, png).is_some() {
                    return Err(protocol("Duplicate final image index"));
                }
            }
            offset += used;
        }
        self.pending.drain(..offset);
        Ok(())
    }

    pub fn finish(self) -> StudioResult<Vec<Vec<u8>>> {
        if !self.pending.is_empty() {
            return Err(protocol("Truncated MessagePack stream"));
        }
        if self.images.is_empty() {
            return Err(protocol("Stream contains no final PNG"));
        }
        Ok(self.images.into_values().collect())
    }
}

fn decode_event(
    frame: ValueRef<'_>,
    total_steps: u32,
    on_preview: &PreviewCallback,
) -> StudioResult<Option<(Option<u32>, Vec<u8>)>> {
    let ValueRef::Map(fields) = frame else {
        return Err(protocol("Expected a frame map"));
    };
    let field = |keys: &[&str]| {
        fields
            .iter()
            .find_map(|(k, v)| string(k).filter(|key| keys.contains(key)).map(|_| v))
    };
    let number = |keys: &[&str]| {
        field(keys)
            .and_then(ValueRef::as_u64)
            .and_then(|v| u32::try_from(v).ok())
    };
    let event = field(&["event_type", "type", "event"])
        .and_then(string)
        .ok_or_else(|| protocol("Missing image event type"))?;
    if event == "error" {
        // Remote bodies can contain prompts, credentials or other private details.
        return Err(protocol("NovelAI reported a generation error"));
    }
    let data = image_data(
        field(&["image", "image_base64", "data"]).ok_or_else(|| protocol("Missing frame image"))?,
    )?;
    if data.is_empty() {
        return Err(protocol("Empty frame image"));
    }
    match event {
        "intermediate" | "preview" | "denoising" => {
            on_preview(DenoisingFrame {
                step: number(&["step", "step_ix", "step_index"]).unwrap_or(0),
                total_steps: number(&["total_steps", "steps", "totalSteps"]).unwrap_or(total_steps),
                image_base64: STANDARD.encode(&data),
            });
            Ok(None)
        }
        "final" | "result" => {
            verify_png(&data)?;
            Ok(Some((
                number(&["samp_ix", "sample_index"]),
                data.into_owned(),
            )))
        }
        _ => Err(protocol("Unknown image event type")),
    }
}

pub fn decode_msgpack_stream(
    raw: &[u8],
    on_preview: &PreviewCallback,
) -> StudioResult<Vec<Vec<u8>>> {
    let mut decoder = MsgpackStreamDecoder::new();
    decoder.feed(raw, on_preview)?;
    decoder.finish()
}
