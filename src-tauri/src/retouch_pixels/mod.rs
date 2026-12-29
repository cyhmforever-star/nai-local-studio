//! Local preparation and recovery-safe compositing for masked edits.
//! The wire image may be resized, cropped, flattened, or sanitized. It is
//! never the base for compositing. Keep the original PNG until recovery ends.

mod blend;
mod selection;
#[cfg(test)]
mod tests;

use selection::Mask;
pub use selection::{plan, PixelPlan};

use crate::{
    imaging::{flatten, lanczos3_resize},
    metadata::png_dimensions,
    retouch::Selection,
    StudioError, StudioResult,
};
use image::{
    codecs::png::PngDecoder, metadata::Orientation, DynamicImage, ImageDecoder, ImageFormat,
    RgbaImage,
};
use std::io::Cursor;

pub struct PreparedPixels {
    pub plan: PixelPlan,
    pub image: Vec<u8>,
    pub mask: Vec<u8>,
}

// The caller has already bounded the expected dimensions in Mask::new.
// Reject mismatched frames before decoding or attempting any resampling.
fn decode(png: &[u8], size: (u32, u32)) -> StudioResult<DynamicImage> {
    let invalid = |_| StudioError::Validation("无法读取微调 PNG。".into());
    if png_dimensions(png)? != size {
        return Err(StudioError::Validation(
            "图片尺寸与微调范围不符，已停止合成。".into(),
        ));
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(size.0);
    limits.max_image_height = Some(size.1);
    limits.max_alloc = Some(128 * 1024 * 1024);
    let mut decoder = PngDecoder::with_limits(Cursor::new(png), limits).map_err(invalid)?;
    if decoder.is_apng().map_err(invalid)?
        || decoder.orientation().map_err(invalid)? != Orientation::NoTransforms
    {
        return Err(StudioError::Validation(
            "请使用未经旋转标记的静态 PNG 进行局部重绘。".into(),
        ));
    }
    DynamicImage::from_decoder(decoder).map_err(invalid)
}

fn encode(image: &DynamicImage) -> StudioResult<Vec<u8>> {
    let mut bytes = Cursor::new(Vec::new());
    image
        .write_to(&mut bytes, ImageFormat::Png)
        .map_err(|_| StudioError::Validation("无法生成微调 PNG。".into()))?;
    Ok(bytes.into_inner())
}

// The common non-focus path already has the exact generation dimensions.
// Preserve its pixel buffer instead of allocating another full-size crop.
fn resize(image: DynamicImage, width: u32, height: u32) -> DynamicImage {
    if (image.width(), image.height()) == (width, height) {
        image
    } else {
        lanczos3_resize(&image, width, height)
    }
}

pub(crate) fn clean_wire_copy(image: &mut RgbaImage) {
    for pixel in image.pixels_mut() {
        // A previous local edit can break a Stealth header but leave parts of
        // its payload in the untouched alpha LSBs. Remove the bit from every
        // alpha sample on this copy, preserving the 0 / 255 endpoints.
        let a = pixel[3];
        pixel[3] = (a & 0xfe) | (a >> 7);
        if pixel[3] == 0 {
            pixel.0 = [0; 4];
        }
    }
}

pub fn prepare(
    source_png: &[u8],
    selection: &Selection,
    focus: bool,
    keep_alpha: bool,
) -> StudioResult<PreparedPixels> {
    let mask = Mask::new(selection, focus)?;
    let plan = mask.plan;
    let crop = plan.crop;
    let size = (selection.width, selection.height);
    let mut source = {
        let image = decode(source_png, size)?;
        if (crop.width, crop.height) == size {
            image
        } else {
            image.crop_imm(crop.x, crop.y, crop.width, crop.height)
        }
    }
    .into_rgba8();
    clean_wire_copy(&mut source);
    let mut image = resize(DynamicImage::ImageRgba8(source), plan.width, plan.height);
    if !keep_alpha {
        image = flatten(image, 255);
    }
    Ok(PreparedPixels {
        plan,
        image: encode(&image)?,
        mask: encode(&DynamicImage::ImageLuma8(mask.wire_mask()))?,
    })
}

/// A deterministic local operation, safe to repeat with the same staged
/// response. Write no alpha-channel metadata, even in otherwise empty pixels.
pub fn composite(
    source_png: &[u8],
    response_png: &[u8],
    selection: &Selection,
    focus: bool,
    blend: bool,
) -> StudioResult<Vec<u8>> {
    let mask = Mask::new(selection, focus)?;
    let PixelPlan {
        width,
        height,
        crop,
        ..
    } = mask.plan;
    let response = decode(response_png, (width, height))?;
    let patch = resize(response, crop.width, crop.height).into_rgba8();
    let original = decode(source_png, (selection.width, selection.height))?;
    encode(&blend::paste(original, patch, mask, blend))
}
