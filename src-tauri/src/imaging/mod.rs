//! Conditioning images are decoded locally. Only re-encoded pixels go on the wire.
mod references;
mod resample;

use crate::{StudioError, StudioResult};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Rgb, RgbImage};
use std::io::Cursor;

pub use references::{
    prepare_v45_precise_reference, prepare_v5_precise_reference, reference_bucket,
    V45_REFERENCE_CANVASES, V5_REFERENCE_BUCKETS,
};
pub use resample::lanczos3_resize;

pub const MAX_PIXELS: u32 = 3_145_728;
const STEALTH_MAX_PIXELS: u64 = 16_777_216;
const GRID: u32 = 64;

pub fn nearest_grid(dim: u32) -> u32 {
    (dim.saturating_add(GRID / 2) / GRID * GRID).max(GRID)
}

pub fn max_samples(width: u32, height: u32) -> u32 {
    match width.saturating_mul(height) {
        0 => 0,
        1..=360_448 => 8,
        360_449..=409_600 => 6,
        409_601..=MAX_PIXELS => 4,
        _ => 0,
    }
}

pub fn validate_dimensions_and_samples(
    width: u32,
    height: u32,
    n_samples: u32,
) -> StudioResult<(u32, u32)> {
    if width == 0 || height == 0 {
        return Err(StudioError::Validation(
            "Image dimensions must be positive".into(),
        ));
    }
    let (width, height) = (nearest_grid(width), nearest_grid(height));
    let limit = max_samples(width, height);
    if limit == 0 {
        return Err(StudioError::Validation(format!(
            "{width}x{height} exceeds {MAX_PIXELS} pixels"
        )));
    }
    if !(1..=limit).contains(&n_samples) {
        return Err(StudioError::Validation(format!(
            "{width}x{height} allows 1 to {limit} images per request"
        )));
    }
    Ok((width, height))
}

pub fn clean_stealth_alpha(png_or_image_bytes: &[u8]) -> StudioResult<DynamicImage> {
    let invalid = |_| StudioError::Validation("Invalid or unsupported conditioning image".into());
    let mut reader = ImageReader::new(Cursor::new(png_or_image_bytes))
        .with_guessed_format()
        .map_err(|_| StudioError::Validation("Cannot read image format".into()))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(65_536);
    limits.max_image_height = Some(65_536);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(invalid)?;
    let (w, h) = decoder.dimensions();
    let area = u64::from(w) * u64::from(h);
    if area == 0 || area > 64 * 1024 * 1024 {
        return Err(StudioError::Validation(
            "Invalid or oversized conditioning image".into(),
        ));
    }
    let orientation = decoder.orientation().ok();
    let mut image = DynamicImage::from_decoder(decoder).map_err(invalid)?;
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    if !image.color().has_alpha() {
        return Ok(DynamicImage::ImageRgb8(image.into_rgb8()));
    }

    let mut rgba = image.into_rgba8();
    let mut magic = [0u8; 15];
    if (magic.len() as u64 * 8..=STEALTH_MAX_PIXELS).contains(&area) {
        // The high bit of the first byte is at (0, 0). Subsequent bits go down a column.
        let height = rgba.height();
        for (i, byte) in magic.iter_mut().enumerate() {
            for bit in 0..8 {
                let p = i as u32 * 8 + bit;
                *byte = (*byte << 1) | (rgba.get_pixel(p / height, p % height)[3] & 1);
            }
        }
        if &magic == b"stealth_pngcomp" || &magic == b"stealth_pnginfo" {
            for pixel in rgba.pixels_mut() {
                pixel[3] = match pixel[3] {
                    254 => 255,
                    1 => 0,
                    a => a,
                };
            }
        }
    }
    Ok(DynamicImage::ImageRgba8(rgba))
}

pub(crate) fn flatten(img: DynamicImage, background: u8) -> DynamicImage {
    let Some(rgba) = img.as_rgba8() else {
        return img;
    };
    let mut out = RgbImage::new(rgba.width(), rgba.height());
    for (dst, src) in out.pixels_mut().zip(rgba.pixels()) {
        let a = u32::from(src[3]);
        // The denominator is odd, so the exact mix can never be a half-integer.
        *dst = Rgb([src[0], src[1], src[2]]
            .map(|v| ((u32::from(v) * a + u32::from(background) * (255 - a) + 127) / 255) as u8));
    }
    DynamicImage::ImageRgb8(out)
}

fn encode_png(img: &DynamicImage) -> StudioResult<Vec<u8>> {
    let mut bytes = Cursor::new(Vec::new());
    img.write_to(&mut bytes, ImageFormat::Png)
        .map_err(|_| StudioError::Validation("Cannot encode conditioning PNG".into()))?;
    Ok(bytes.into_inner())
}

/// Keep alpha by default. The V4.5 wire path composites the resized image onto white.
pub fn prepare_img2img_image(
    image_bytes: &[u8],
    target_width: u32,
    target_height: u32,
) -> StudioResult<Vec<u8>> {
    prepare_img2img_for_model(image_bytes, target_width, target_height, true)
}

pub(crate) fn prepare_img2img_for_model(
    image_bytes: &[u8],
    width: u32,
    height: u32,
    keep_alpha: bool,
) -> StudioResult<Vec<u8>> {
    let (width, height) = validate_dimensions_and_samples(width, height, 1)?;
    let image = lanczos3_resize(&clean_stealth_alpha(image_bytes)?, width, height);
    let image = if keep_alpha {
        image
    } else {
        flatten(image, 255)
    };
    encode_png(&image)
}
