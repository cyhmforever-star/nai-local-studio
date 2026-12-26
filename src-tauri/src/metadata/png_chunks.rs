//! Walk the original bytes to retain ordering across all three text chunk types.
use super::{inflate, RawMetadata, MAX_INFLATED};
use crate::{StudioError, StudioResult};
use flate2::{read::ZlibDecoder, Crc};

const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

struct Chunk<'a> {
    kind: &'a [u8],
    data: &'a [u8],
    bytes: &'a [u8],
}

fn chunks(png: &[u8]) -> impl Iterator<Item = Chunk<'_>> {
    let mut rest = png.strip_prefix(SIGNATURE).unwrap_or_default();
    std::iter::from_fn(move || {
        let size = u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) as usize;
        let bytes = rest.get(..size.checked_add(12)?)?;
        let kind = &bytes[4..8];
        rest = if kind == b"IEND" {
            &[]
        } else {
            &rest[bytes.len()..]
        };
        Some(Chunk {
            kind,
            data: &bytes[8..8 + size],
            bytes,
        })
    })
}

fn invalid_png() -> StudioError {
    StudioError::Validation("Invalid or incomplete PNG".into())
}

pub(crate) fn png_dimensions(png: &[u8]) -> StudioResult<(u32, u32)> {
    let mut iter = chunks(png);
    let header = iter
        .next()
        .filter(|c| c.kind == b"IHDR" && c.data.len() == 13)
        .ok_or_else(invalid_png)?;
    let width = u32::from_be_bytes(header.data[..4].try_into().unwrap());
    let height = u32::from_be_bytes(header.data[4..8].try_into().unwrap());
    if width == 0
        || height == 0
        || !iter.any(|c| c.kind == b"IDAT")
        || !iter.any(|c| c.kind == b"IEND" && c.data.is_empty())
    {
        return Err(invalid_png());
    }
    Ok((width, height))
}

fn split_nul(data: &[u8]) -> Option<(&[u8], &[u8])> {
    let i = data.iter().position(|&v| v == 0)?;
    Some((&data[..i], &data[i + 1..]))
}

// PNG Latin-1 is decoded as Windows-1252 by web browsers.
fn latin1(data: &[u8]) -> String {
    const C1: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
        '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}',
        'ž', 'Ÿ',
    ];
    data.iter()
        .map(|&b| match b {
            0x80..=0x9f => C1[usize::from(b - 0x80)],
            _ => char::from(b),
        })
        .collect()
}

fn text_body(chunk: &Chunk<'_>, limit: usize) -> Option<String> {
    let (_, rest) = split_nul(chunk.data)?;
    match chunk.kind {
        b"tEXt" if rest.len() <= limit => Some(latin1(rest)),
        b"zTXt" => Some(latin1(&inflate(
            ZlibDecoder::new(rest.strip_prefix(&[0])?),
            limit,
        )?)),
        b"iTXt" => {
            let (&flag, rest) = rest.split_first()?;
            let (_, rest) = split_nul(rest.strip_prefix(&[0])?)?; // language
            let (_, text) = split_nul(rest)?; // translated keyword
            let decoded;
            let text = match flag {
                0 if text.len() <= limit => text,
                1 => {
                    decoded = inflate(ZlibDecoder::new(text), limit)?;
                    &decoded
                }
                _ => return None,
            };
            Some(String::from_utf8_lossy(text).into_owned())
        }
        _ => None,
    }
}

fn keyword<'a>(chunk: &Chunk<'a>) -> Option<&'a [u8]> {
    if !matches!(chunk.kind, b"tEXt" | b"iTXt" | b"zTXt") {
        return None;
    }
    let (key, _) = split_nul(chunk.data)?;
    (1..=79).contains(&key.len()).then_some(key)
}

pub(crate) fn png_text_chunks(png: &[u8]) -> RawMetadata {
    let mut out = RawMetadata::new();
    let mut remaining = MAX_INFLATED;
    for chunk in chunks(png) {
        if let Some(key) = keyword(&chunk) {
            if let Some(value) = text_body(&chunk, remaining) {
                remaining = remaining.saturating_sub(value.len() + key.len());
                out.insert(key.iter().copied().map(char::from).collect(), value);
                if remaining == 0 {
                    break;
                }
            }
        }
    }
    out
}

pub(super) fn png_source(png: &[u8]) -> Option<String> {
    chunks(png)
        .filter(|chunk| keyword(chunk) == Some(b"Source"))
        .filter_map(|chunk| text_body(&chunk, 4096))
        .last()
}

/// Vibe import uses the first naidata, including when there is no Comment.
pub(crate) fn first_naidata(png: &[u8]) -> Option<String> {
    chunks(png)
        .filter(|chunk| keyword(chunk) == Some(b"naidata"))
        .find_map(|chunk| text_body(&chunk, MAX_INFLATED))
}

pub(crate) fn raw_exif_chunk(png: &[u8]) -> Option<&[u8]> {
    chunks(png)
        .find(|chunk| chunk.kind == b"eXIf")
        .map(|chunk| chunk.data)
}

fn write_itxt(out: &mut Vec<u8>, key: &[u8], text: &str) -> StudioResult<()> {
    let size = u32::try_from(key.len() + 5 + text.len()).map_err(|_| invalid_png())?;
    out.extend(size.to_be_bytes());
    let start = out.len();
    out.extend(b"iTXt");
    out.extend(key);
    out.extend([0; 5]); // keyword NUL, flag 0, method 0, empty language and translated keyword
    out.extend(text.as_bytes());
    let mut crc = Crc::new();
    crc.update(&out[start..]);
    out.extend(crc.sum().to_be_bytes());
    Ok(())
}

/// Replace the supplied keywords directly after IHDR. Other chunks, including
/// the original IDAT stream and any alpha-channel payload, are copied verbatim.
pub fn embed_png_text_chunks(png_bytes: &[u8], entries: &[(&str, &str)]) -> StudioResult<Vec<u8>> {
    png_dimensions(png_bytes)?;
    let mut parts = chunks(png_bytes);
    let mut out = Vec::with_capacity(png_bytes.len());
    out.extend(SIGNATURE);
    out.extend(parts.next().ok_or_else(invalid_png)?.bytes);
    let mut keys = Vec::with_capacity(entries.len());
    for &(key, text) in entries {
        if !(1..=79).contains(&key.chars().count())
            || key.starts_with(' ')
            || key.ends_with(' ')
            || key.contains("  ")
            || !key.chars().all(|c| matches!(c, ' '..='~' | '¡'..='ÿ'))
            || text.contains('\0')
            || text.len() > MAX_INFLATED
        {
            return Err(StudioError::Validation("Invalid PNG text entry".into()));
        }
        let key: Vec<u8> = key.chars().map(|c| c as u8).collect();
        write_itxt(&mut out, &key, text)?;
        keys.push(key);
    }
    for chunk in parts {
        if !keyword(&chunk).is_some_and(|k| keys.iter().any(|key| key == k)) {
            out.extend(chunk.bytes);
        }
    }
    Ok(out)
}
