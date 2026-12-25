//! The browser's Pica Lanczos3 rounds its kernel to f32, then convolves with
//! 14-bit integer tap weights. A floating-point image resize differs at edges.
use image::{buffer::ConvertBuffer, DynamicImage, Rgba, RgbaImage};
use std::f64::consts::PI;

const FIXED_ONE: f64 = 16383.0;

fn lanczos(x: f64) -> f64 {
    let x = x.abs();
    if x >= 3.0 {
        return 0.0;
    }
    if x < 1.1920929e-7 {
        return 1.0;
    }
    let t = x * PI;
    t.sin() / t * (t / 3.0).sin() / (t / 3.0)
}

struct Filter {
    first: usize,
    weights: Vec<i64>,
}

fn filters(source: u32, scaled: u32, visible: u32) -> Vec<Filter> {
    let scale = f64::from(scaled) / f64::from(source);
    let inverse = scale.recip();
    let clamped = scale.min(1.0);
    let window = 3.0 / clamped;
    let offset = (scaled - visible) / 2;
    let mut raw = Vec::new();
    let mut result = Vec::with_capacity(visible as usize);
    for i in offset..offset + visible {
        let center = (f64::from(i) + 0.5) * inverse;
        let first = (center - window).floor().max(0.0) as u32;
        let last = ((center + window).ceil() as u32).min(source - 1);
        raw.clear();
        let mut total = 0.0;
        for pixel in first..=last {
            let weight = lanczos((f64::from(pixel) + 0.5 - center) * clamped);
            total += weight;
            raw.push(weight as f32);
        }
        let mut stored_sum = 0.0;
        let mut weights: Vec<_> = raw
            .iter()
            .map(|&v| {
                let normalized = f64::from(v) / total;
                stored_sum += normalized;
                (FIXED_ONE * normalized + 0.5).floor() as i64
            })
            .collect();
        // Pica uses half the *destination* size as its correction index.
        if let Some(mid) = weights.get_mut((scaled >> 1) as usize) {
            *mid += (FIXED_ONE * (1.0 - stored_sum) + 0.5).floor() as i64;
        }
        while weights.last() == Some(&0) {
            weights.pop();
        }
        let zeros = weights.iter().take_while(|&&v| v == 0).count();
        weights.drain(..zeros);
        result.push(Filter {
            first: first as usize + zeros,
            weights,
        });
    }
    result
}

fn horizontal(row: &[u8], filter: &Filter) -> [u16; 4] {
    let mut sum = [0i64; 4];
    for (pixel, &weight) in row[filter.first * 4..]
        .as_chunks::<4>()
        .0
        .iter()
        .zip(&filter.weights)
    {
        let alpha_weight = i64::from(pixel[3]) * weight;
        sum[0] += i64::from(pixel[0]) * alpha_weight;
        sum[1] += i64::from(pixel[1]) * alpha_weight;
        sum[2] += i64::from(pixel[2]) * alpha_weight;
        sum[3] += alpha_weight;
    }
    for color in &mut sum[..3] {
        *color /= 255;
    }
    sum.map(|v| (v >> 7).max(0) as u16)
}

fn rounded(value: i64) -> u8 {
    ((value + 8192) >> 14).clamp(0, 255) as u8
}

fn vertical(column: &[[u16; 4]], filter: &Filter, alpha: bool) -> Rgba<u8> {
    let mut sum = [0i64; 4];
    for (pixel, &weight) in column[filter.first..].iter().zip(&filter.weights) {
        sum[0] += i64::from(pixel[0]) * weight;
        sum[1] += i64::from(pixel[1]) * weight;
        sum[2] += i64::from(pixel[2]) * weight;
        sum[3] += i64::from(pixel[3]) * weight;
    }
    let a = if alpha { rounded(sum[3] >> 7) } else { 255 };
    let color = |v: i64| {
        let v = v >> 7;
        rounded(if a == 0 || a == 255 {
            v
        } else {
            v * 255 / i64::from(a)
        })
    };
    Rgba([color(sum[0]), color(sum[1]), color(sum[2]), a])
}

pub(super) fn resize_center(
    img: &DynamicImage,
    (sw, sh): (u32, u32),
    (width, height): (u32, u32),
) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return DynamicImage::new_rgba8(width, height);
    }
    let alpha = img.color().has_alpha()
        && img.as_rgba8().map_or_else(
            || img.to_rgba8().pixels().any(|p| p[3] < 255),
            |rgba| rgba.pixels().any(|p| p[3] < 255),
        );
    if (w, h) == (sw, sh) {
        let crop = img.crop_imm((sw - width) / 2, (sh - height) / 2, width, height);
        return if alpha {
            DynamicImage::ImageRgba8(crop.into_rgba8())
        } else {
            DynamicImage::ImageRgb8(crop.into_rgb8())
        };
    }

    let src = img.to_rgba8();
    let xs = filters(w, sw, width);
    let ys = filters(h, sh, height);
    let mut out = RgbaImage::new(width, height);
    // Store one horizontal result column at a time, even for extreme aspect ratios.
    let mut column = vec![[0u16; 4]; h as usize];
    let start = ys.iter().map(|f| f.first).min().unwrap_or(0);
    let end = ys
        .iter()
        .map(|f| f.first + f.weights.len())
        .max()
        .unwrap_or(0);
    let stride = w as usize * 4;
    for (x, fx) in xs.iter().enumerate() {
        for (dst, row) in column[start..end]
            .iter_mut()
            .zip(src.as_raw()[start * stride..end * stride].chunks_exact(stride))
        {
            *dst = horizontal(row, fx);
        }
        for (y, fy) in ys.iter().enumerate() {
            out.put_pixel(x as u32, y as u32, vertical(&column, fy, alpha));
        }
    }
    if alpha {
        DynamicImage::ImageRgba8(out)
    } else {
        DynamicImage::ImageRgb8(out.convert())
    }
}

pub fn lanczos3_resize(img: &DynamicImage, width: u32, height: u32) -> DynamicImage {
    let size = (width.max(1), height.max(1));
    resize_center(img, size, size)
}
