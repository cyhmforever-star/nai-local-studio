use super::{json_metadata, raw_exif_chunk, RawMetadata, MAX_INFLATED};
use ::exif::{Exif, In, Reader, Tag, Value};
use std::io::Cursor;

fn decode_user_comment(raw: &[u8]) -> String {
    if let Some(body) = raw.strip_prefix(b"UNICODE\0") {
        let (body, read) = if let Some(bytes) = body.strip_prefix(b"\xff\xfe") {
            (bytes, u16::from_le_bytes as fn([u8; 2]) -> u16)
        } else {
            (
                body.strip_prefix(b"\xfe\xff").unwrap_or(body),
                u16::from_be_bytes as fn([u8; 2]) -> u16,
            )
        };
        let words = body.as_chunks::<2>().0.iter().copied().map(read);
        char::decode_utf16(words)
            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect()
    } else {
        let body = raw
            .strip_prefix(b"ASCII\0\0\0")
            .or_else(|| raw.strip_prefix(&[0; 8]))
            .or_else(|| raw.strip_prefix(b"UTF-8\0\0\0"))
            .unwrap_or(raw);
        String::from_utf8_lossy(body).into_owned()
    }
}

fn webp_exif_chunk(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let kind = &bytes[offset..offset + 4];
        let len = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().ok()?) as usize;
        let data_end = offset + 8 + len;
        if data_end > bytes.len() {
            return None;
        }
        if kind == b"EXIF" {
            return Some(&bytes[offset + 8..data_end]);
        }
        offset = data_end + (len & 1);
    }
    None
}

fn read_exif(bytes: &[u8]) -> Option<Exif> {
    if let Ok(exif) = Reader::new().read_from_container(&mut Cursor::new(bytes)) {
        return Some(exif);
    }
    let raw_tiff = raw_exif_chunk(bytes)
        .or_else(|| webp_exif_chunk(bytes))
        .unwrap_or(bytes);
    let tiff = raw_tiff.strip_prefix(b"Exif\0\0").unwrap_or(raw_tiff);
    Reader::new().read_raw(tiff.to_vec()).ok()
}

/// kamadak-exif follows the Exif IFD pointer in PNG eXIf, JPEG APP1 and WebP EXIF.
pub(super) fn extract(bytes: &[u8]) -> Option<RawMetadata> {
    let exif = read_exif(bytes)?;
    let raw = match &exif.get_field(Tag::UserComment, In::PRIMARY)?.value {
        Value::Undefined(data, _) | Value::Byte(data) => data,
        Value::Ascii(strings) => strings.first()?,
        _ => return None,
    };
    if !(8..=MAX_INFLATED).contains(&raw.len()) {
        return None;
    }
    let text = decode_user_comment(raw);
    let mut fields = json_metadata(text.trim_end_matches('\0').as_bytes())?;
    for value in fields.values_mut() {
        value.retain(|c| c != '\0');
    }
    Some(fields)
}
