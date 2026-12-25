use super::{inflate, json_metadata, RawMetadata, MAX_INFLATED};
use crate::{StudioError, StudioResult};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, RgbaImage};
use std::io::{Cursor, Write};

pub const STEALTH_MAX_PIXELS: u64 = 16_777_216;
const COMPRESSED: &[u8; 15] = b"stealth_pngcomp";
const PLAIN: &[u8; 15] = b"stealth_pnginfo";
const HEADER_BYTES: usize = COMPRESSED.len() + 4;

fn capacity((width, height): (u32, u32)) -> StudioResult<usize> {
    let pixels = u64::from(width) * u64::from(height);
    if pixels > STEALTH_MAX_PIXELS {
        return Err(StudioError::Validation(
            "Image exceeds stealth pixel limit".into(),
        ));
    }
    Ok(pixels as usize / 8)
}

fn unreadable(_: image::ImageError) -> StudioError {
    StudioError::Validation("Unreadable image".into())
}

pub(super) fn extract(bytes: &[u8]) -> StudioResult<Option<RawMetadata>> {
    let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let decoder = reader.into_decoder().map_err(unreadable)?;
    let room = capacity(decoder.dimensions())?;
    if room <= HEADER_BYTES || !decoder.color_type().has_alpha() {
        return Ok(None);
    }
    let rgba = DynamicImage::from_decoder(decoder)
        .map_err(unreadable)?
        .into_rgba8();
    let height = rgba.height() as usize;
    // One byte is eight successive alpha LSBs down the column, MSB first.
    let mut stream = (0..room).map(|i| {
        (i * 8..i * 8 + 8).fold(0u8, |byte, p| {
            (byte << 1) | (rgba.get_pixel((p / height) as u32, (p % height) as u32)[3] & 1)
        })
    });
    let mut header = [0u8; HEADER_BYTES];
    for (byte, value) in header.iter_mut().zip(&mut stream) {
        *byte = value;
    }
    let compressed = match &header[..15] {
        magic if magic == COMPRESSED => true,
        magic if magic == PLAIN => false,
        _ => return Ok(None),
    };
    let bits = u32::from_be_bytes(header[15..].try_into().unwrap());
    let length = bits.div_ceil(8) as usize;
    if length == 0 || length > room - HEADER_BYTES {
        return Ok(None);
    }
    let data: Vec<_> = stream.take(length).collect();
    Ok(if compressed {
        inflate(GzDecoder::new(data.as_slice()), MAX_INFLATED).and_then(|text| json_metadata(&text))
    } else {
        json_metadata(&data)
    })
}

fn embed_stealth_payload(
    rgba_img: &RgbaImage,
    magic: &[u8; 15],
    payload: &[u8],
) -> StudioResult<Vec<u8>> {
    let room = capacity(rgba_img.dimensions())?;
    if HEADER_BYTES + payload.len() > room {
        return Err(StudioError::Validation(
            "Metadata exceeds image capacity".into(),
        ));
    }
    let bit_len = (payload.len() as u32 * 8).to_be_bytes();
    let mut result = rgba_img.clone();
    let height = result.height() as usize;
    let data = magic
        .iter()
        .copied()
        .chain(bit_len)
        .chain(payload.iter().copied());
    for (i, byte) in data.enumerate() {
        for bit in 0..8 {
            let p = i * 8 + bit;
            let alpha = &mut result.get_pixel_mut((p / height) as u32, (p % height) as u32)[3];
            *alpha = (*alpha & 0xfe) | ((byte >> (7 - bit)) & 1);
        }
    }
    let mut png = Cursor::new(Vec::new());
    result
        .write_to(&mut png, ImageFormat::Png)
        .map_err(unreadable)?;
    Ok(png.into_inner())
}

/// Encode only the alpha LSBs occupied by the header and gzip payload.
pub fn embed_stealth_pngcomp(rgba_img: &RgbaImage, metadata_json: &str) -> StudioResult<Vec<u8>> {
    capacity(rgba_img.dimensions())?;
    if metadata_json.len() > MAX_INFLATED || json_metadata(metadata_json.as_bytes()).is_none() {
        return Err(StudioError::Validation(
            "Expected a JSON metadata object".into(),
        ));
    }
    let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
    gzip.write_all(metadata_json.as_bytes())?;
    let payload = gzip.finish()?;
    embed_stealth_payload(rgba_img, COMPRESSED, &payload)
}

/// Encode uncompressed UTF-8 JSON metadata into column-major alpha LSBs (`stealth_pnginfo`).
pub fn embed_stealth_pnginfo(rgba_img: &RgbaImage, metadata_json: &str) -> StudioResult<Vec<u8>> {
    capacity(rgba_img.dimensions())?;
    if metadata_json.len() > MAX_INFLATED || json_metadata(metadata_json.as_bytes()).is_none() {
        return Err(StudioError::Validation(
            "Expected a JSON metadata object".into(),
        ));
    }
    embed_stealth_payload(rgba_img, PLAIN, metadata_json.as_bytes())
}
