use super::selection::{Mark, Mask};
use image::{DynamicImage, RgbaImage};

// Keep in sync with the source-resolution preview. A protected pixel can
// never receive a nonzero weight, even inside the 8 px transition band.
const OUTER: u8 = 8;
const SOLID: u8 = OUTER + 1;

/// One pass over the four preceding neighbours. Repeating on the reversed
/// raster yields exact Chebyshev distances without a per-pixel window scan.
fn pass(field: &mut [u8], width: usize) {
    for i in 0..field.len() {
        if field[i] <= 1 {
            continue;
        }
        let x = i % width;
        let mut distance = field[i];
        if x > 0 {
            distance = distance.min(field[i - 1] + 1);
        }
        if i >= width {
            let above = i - width;
            distance = distance.min(field[above] + 1);
            if x > 0 {
                distance = distance.min(field[above - 1] + 1);
            }
            if x + 1 < width {
                distance = distance.min(field[above + 1] + 1);
            }
        }
        field[i] = distance;
    }
}

fn weights(mask: &Mask, stride: usize, blend: bool) -> Vec<u8> {
    let crop = mask.plan.crop;
    let width = crop.width as usize;
    let rows = || {
        mask.marks
            .chunks_exact(stride)
            .skip(crop.y as usize)
            .take(crop.height as usize)
            .flat_map(|row| &row[crop.x as usize..][..width])
    };
    let mut field: Vec<u8> = rows()
        .map(|&mark| match (blend, mark) {
            (true, Mark::Paint) => 0,
            (true, _) => SOLID,
            (false, Mark::Paint) => 2,
            (false, _) => 0,
        })
        .collect();
    pass(&mut field, width);
    field.reverse();
    pass(&mut field, width);
    field.reverse();
    for (value, &mark) in field.iter_mut().zip(rows()) {
        *value = match (mark, blend) {
            (Mark::Protect, _) => 0,
            (_, true) => SOLID - *value,
            (Mark::Paint, false) if *value == 1 => 2 * SOLID / 3,
            (Mark::Paint, false) => SOLID,
            _ => 0,
        };
    }
    field
}

// Interpolate premultiplied colours to keep invisible RGB from bleeding into
// semi-transparent edges. Retain full precision until the final rounding.
fn mix(base: [u64; 4], patch: [u64; 4], weight: u8) -> [u64; 4] {
    let total = u64::from(SOLID);
    let alpha_a = base[3] * (total - u64::from(weight));
    let alpha_b = patch[3] * u64::from(weight);
    let sum = alpha_a + alpha_b;
    if sum == 0 {
        return [0; 4];
    }
    let colour = |i: usize| (base[i] * alpha_a + patch[i] * alpha_b + sum / 2) / sum;
    [colour(0), colour(1), colour(2), (sum + total / 2) / total]
}

pub(super) fn paste(
    original: DynamicImage,
    patch: RgbaImage,
    mask: Mask,
    blend: bool,
) -> DynamicImage {
    let crop = mask.plan.crop;
    let weights = weights(&mask, original.width() as usize, blend);
    drop(mask);
    let kind = original.color();
    // Imported PNGs can be 16-bit. Converting the entire canvas to the
    // service's 8-bit format would silently alter every protected pixel.
    let mut output = if kind.bits_per_pixel() > u16::from(kind.channel_count()) * 8 {
        DynamicImage::ImageRgba16(original.into_rgba16())
    } else {
        DynamicImage::ImageRgba8(original.into_rgba8())
    };
    for ((x, y, new), weight) in patch.enumerate_pixels().zip(weights) {
        if weight == 0 {
            continue;
        }
        let (x, y) = (crop.x + x, crop.y + y);
        match &mut output {
            DynamicImage::ImageRgba8(image) => {
                let old = image.get_pixel_mut(x, y);
                old.0 = mix(old.0.map(u64::from), new.0.map(u64::from), weight).map(|v| v as u8);
            }
            DynamicImage::ImageRgba16(image) => {
                let old = image.get_pixel_mut(x, y);
                let patch = new.0.map(|v| u64::from(v) * 257);
                old.0 = mix(old.0.map(u64::from), patch, weight).map(|v| v as u16);
            }
            _ => unreachable!("output was converted to RGBA"),
        }
    }
    output
}
