use super::{clean_stealth_alpha, encode_png, flatten, lanczos3_resize, resample};
use crate::StudioResult;
use image::{imageops, DynamicImage, RgbImage};

pub const V45_REFERENCE_CANVASES: [(u32, u32); 3] = [(1024, 1536), (1536, 1024), (1472, 1472)];
pub const V5_REFERENCE_BUCKETS: [(u32, u32); 97] = buckets();

const fn buckets() -> [(u32, u32); 97] {
    // Portrait ranges in UI order. Mirroring in reverse keeps the first match on ties.
    let ranges = [
        (256, 4096, 3328),
        (320, 3264, 2752),
        (384, 2688, 2368),
        (448, 2304, 2112),
        (512, 2048, 1856),
        (576, 1792, 1664),
        (640, 1600, 1536),
        (704, 1472, 1408),
        (768, 1344, 1280),
        (832, 1216, 1216),
        (896, 1152, 1152),
        (960, 1088, 1088),
    ];
    let mut sizes = [(1024, 1024); 97];
    let mut row = 0;
    let mut index = 0;
    while row < ranges.len() {
        let (width, mut height, shortest) = ranges[row];
        while height >= shortest {
            sizes[index] = (width, height);
            sizes[96 - index] = (height, width);
            index += 1;
            height -= 64;
        }
        row += 1;
    }
    assert!(index == 48);
    sizes
}

fn aspect((w, h): (u32, u32)) -> f64 {
    f64::from(w) / f64::from(h)
}

pub fn reference_bucket(width: u32, height: u32) -> (u32, u32) {
    let target = aspect((width.max(1), height.max(1))).ln();
    let distance = |size| (target - aspect(size).ln()).abs();
    V5_REFERENCE_BUCKETS
        .into_iter()
        .min_by(|&a, &b| distance(a).total_cmp(&distance(b)))
        .unwrap()
}

pub fn prepare_v45_precise_reference(image_bytes: &[u8]) -> StudioResult<(Vec<u8>, u32, u32)> {
    let img = flatten(clean_stealth_alpha(image_bytes)?, 0);
    let ratio = aspect((img.width(), img.height()));
    let distance = |size| (ratio - aspect(size)).abs();
    let (cw, ch) = V45_REFERENCE_CANVASES
        .into_iter()
        .min_by(|&a, &b| distance(a).total_cmp(&distance(b)))
        .unwrap();
    let (w, h) = if ratio > aspect((cw, ch)) {
        (cw, (f64::from(cw) / ratio).round().max(1.0) as u32)
    } else {
        ((f64::from(ch) * ratio).round().max(1.0) as u32, ch)
    };
    let fitted = lanczos3_resize(&img, w, h).into_rgb8();
    let mut canvas = RgbImage::new(cw, ch);
    imageops::replace(
        &mut canvas,
        &fitted,
        i64::from((cw - w).div_ceil(2)),
        i64::from((ch - h).div_ceil(2)),
    );
    Ok((encode_png(&DynamicImage::ImageRgb8(canvas))?, cw, ch))
}

pub fn prepare_v5_precise_reference(image_bytes: &[u8]) -> StudioResult<(Vec<u8>, u32, u32)> {
    let img = flatten(clean_stealth_alpha(image_bytes)?, 0);
    let (w, h) = reference_bucket(img.width(), img.height());
    let scale = (f64::from(w) / f64::from(img.width())).max(f64::from(h) / f64::from(img.height()));
    let sw = w.max((f64::from(img.width()) * scale).round() as u32);
    let sh = h.max((f64::from(img.height()) * scale).round() as u32);
    // Evaluate only the visible centre. Panoramas can have an enormous scaled long edge.
    let cropped = resample::resize_center(&img, (sw, sh), (w, h));
    Ok((encode_png(&cropped)?, w, h))
}
